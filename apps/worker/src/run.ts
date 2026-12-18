// Runs one job. Every handler goes through here (plan Risks): a query outside
// withTenant sees no tenant rows, so a handler that bypassed this would
// silently do nothing.
//
// pg-boss runs a job at least once. The handler's transaction first claims
// the job's key in processed_job; if the key is already there, an earlier
// attempt committed (and was killed before pg-boss marked the job done), so
// this attempt does nothing. The claim, the handler's writes and the
// follow-up jobs it sends commit or roll back together.

import type { Job } from 'pg-boss';

import type { Db } from '../../../packages/db/src/client.js';
import { withTenant, type Tx } from '../../../packages/db/src/tx.js';
import type { JobPayload, JobSpec } from './defineJob.js';

export async function runJob<P extends JobPayload>(db: Db, spec: JobSpec<P>, job: Job<unknown>): Promise<void> {
  const payload = spec.parse(job.data);
  await withTenant(db, payload.orgId, async (trx) => {
    if (!(await claimJob(trx, spec.name, spec.key(payload), payload.orgId, job.id))) return;
    await spec.handler(trx, payload, { jobId: job.id, retryCount: job.retryCount });
  });
}

// true: this transaction holds the key; false: an earlier attempt committed it.
export async function claimJob(trx: Tx, name: string, key: string, orgId: string, jobId: string): Promise<boolean> {
  const row = await trx
    .insertInto('processed_job')
    .values({ org_id: orgId, job_key: `${name}:${key}`, job_name: name, job_id: jobId })
    .onConflict((oc) => oc.columns(['org_id', 'job_key']).doNothing())
    .returning('id')
    .executeTakeFirst();
  return row !== undefined;
}
