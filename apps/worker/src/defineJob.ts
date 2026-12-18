// A job definition: queue, dead-letter queue, retry policy, payload parser,
// idempotency key and handler in one place.
//
// - send(trx, payload) enqueues inside the caller's Kysely transaction
//   (pg-boss's per-call `db` option, plan D6): the job exists if and only if
//   the state change that caused it commits.
// - Payloads carry only ids and orgId. Money never goes into a payload
//   (bigint can't go through JSON), so send() rejects bigints and anything
//   that isn't plain JSON (a Decimal would silently become a string).
// - process(db, job) runs one fetched job through run.ts (or, for agent
//   jobs, agentCall.ts), which guards it with processed_job.

import { fromKysely, type Job, type PgBoss } from 'pg-boss';

import type { Db } from '../../../packages/db/src/client.js';
import type { Tx } from '../../../packages/db/src/tx.js';
import { getBoss } from './boss.js';
import { runJob } from './run.js';

export interface JobPayload {
  orgId: string;
}

export interface Retry {
  limit: number; // retries after the first attempt
  // false: retry at once. Otherwise exponential from delaySeconds, capped at maxSeconds.
  backoff: false | { delaySeconds: number; maxSeconds: number };
}

export interface JobContext {
  jobId: string;
  retryCount: number;
}

export interface QueueSpec<P extends JobPayload> {
  name: string;
  parse: (data: unknown) => P; // throws on a malformed payload
  key: (payload: P) => string; // idempotency key, unique per job name and org
  retry: Retry;
  expireInSeconds: number; // an active job older than this is retried (crash, hang)
  deadLetter: string; // queue that receives the job after its last retry
}

export interface JobSpec<P extends JobPayload> extends QueueSpec<P> {
  // Runs inside withTenant(payload.orgId), after processed_job was claimed.
  // Enqueue follow-up jobs here with their send(trx, …).
  handler: (trx: Tx, payload: P, job: JobContext) => Promise<void>;
}

export interface JobDef<P extends JobPayload> {
  readonly name: string;
  readonly deadLetter: string;
  send(trx: Tx, payload: P): Promise<string>;
  createQueues(boss: PgBoss): Promise<void>;
  process(db: Db, job: Job<unknown>): Promise<void>;
}

// Any job definition, for lists of jobs (send is bivariant as a method).
export type AnyJob = JobDef<never>;

export function defineJob<P extends JobPayload>(spec: JobSpec<P>): JobDef<P> {
  return queueDef(spec, (db, job) => runJob(db, spec, job));
}

// Shared by defineJob and defineAgentJob.
export function queueDef<P extends JobPayload>(spec: QueueSpec<P>, process: JobDef<P>['process']): JobDef<P> {
  if (spec.deadLetter === spec.name) throw new Error(`${spec.name}: the dead-letter queue must be another queue`);
  const { limit, backoff } = spec.retry;
  return {
    name: spec.name,
    deadLetter: spec.deadLetter,
    async send(trx, payload) {
      assertPayload(payload);
      const id = await getBoss().send(spec.name, payload, { db: fromKysely(trx) });
      if (!id) throw new Error(`${spec.name}: pg-boss did not create the job`);
      return id;
    },
    // Idempotent (pg-boss's createQueue does nothing for an existing queue,
    // so changed options need updateQueue). The dead-letter queue first: the
    // queue references it.
    async createQueues(boss) {
      await boss.createQueue(spec.deadLetter);
      await boss.createQueue(spec.name, {
        deadLetter: spec.deadLetter,
        expireInSeconds: spec.expireInSeconds,
        retryLimit: limit,
        ...(backoff ? { retryBackoff: true, retryDelay: backoff.delaySeconds, retryDelayMax: backoff.maxSeconds } : { retryBackoff: false, retryDelay: 0 }),
      });
    },
    process,
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function assertPayload(payload: JobPayload): void {
  if (typeof payload.orgId !== 'string' || !UUID.test(payload.orgId)) throw new TypeError('job payload: orgId must be an organization id');
  plainJson(payload, 'payload');
}

function plainJson(value: unknown, path: string): void {
  if (typeof value === 'bigint') throw new TypeError(`job ${path} is a bigint: payloads carry ids, never money`);
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError(`job ${path} is not a finite number`);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, i) => plainJson(item, `${path}[${i}]`));
    return;
  }
  if (typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    for (const [k, v] of Object.entries(value)) plainJson(v, `${path}.${k}`);
    return;
  }
  throw new TypeError(`job ${path} is not plain JSON (${typeof value === 'object' ? value.constructor?.name : typeof value})`);
}
