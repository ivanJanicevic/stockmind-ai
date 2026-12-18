// Agent jobs in three steps (plan E03-T4), so no transaction is ever held
// open across a provider call:
//   1. reserve the agent_call row (its own transaction);
//   2. call the provider, outside any transaction;
//   3. record the result and enqueue the next job (a second transaction).
//
// The idempotency key task:subject:version:inputHash is unique per org, so
// a second job for the same call finds the reservation instead of calling
// the provider again:
// - succeeded: the result and its follow-up job were committed together,
//   nothing to do;
// - reserved, recently: another attempt is calling the provider right now;
//   throw AgentCallInFlight so pg-boss retries this job later;
// - reserved for longer than staleAfterSeconds (the job's expiry, so the
//   attempt that reserved it has crashed or been expired), or failed: take
//   the reservation over (attempts + 1) and call again. A crash during a
//   provider call can therefore cost a second paid call (plan Risks; E02's
//   budget accounting counts attempts).
// Step 3 only records if the reservation is still this attempt's, so a slow
// attempt that was taken over can't overwrite the newer result.
//
// The provider's raw answer text is stored at the end of step 2, still outside
// any transaction (storeAgentOutput, E02-T4), and step 3 records its pinned
// object with the result. A failure to store it fails the attempt like a
// provider error.
//
// Agent jobs are enqueued only by orchestrator code, and the next job an agent
// job sends must not be an agent job for the same task (agents never trigger
// themselves, CLAUDE.md).

import { sql } from 'kysely';
import type { Job } from 'pg-boss';

import type { Db } from '../../../packages/db/src/client.js';
import { toJsonb } from '../../../packages/db/src/codec.js';
import { storeAgentOutput, type StoredAgentOutput } from '../../../packages/db/src/storage/agentOutputs.js';
import { withTenant, type Tx } from '../../../packages/db/src/tx.js';
import { queueDef, type JobContext, type JobDef, type JobPayload, type QueueSpec } from './defineJob.js';
import { claimJob } from './run.js';

export interface AgentCallSpec {
  companyId: string | null;
  task: string;
  subjectType: string;
  subjectId: string;
  subjectVersion: number | null;
  promptVersion: string; // the task's version
  provider: string;
  model: string;
  inputHash: string; // lowercase sha256 hex of the exact model input: promptHash(task, input) (packages/agents)
}

export interface ProviderResult<O> {
  raw: string; // the full answer text, stored as is
  output: O;
  inputTokens: number | null;
  outputTokens: number | null;
  costMicros: bigint | null;
}

export type Provider<O> = (call: AgentCallSpec & { callId: string; attempt: number }) => Promise<ProviderResult<O>>;

// An agent job's provider: `input` is what the job's load step read (void without one).
export type CallProvider<O, I = void> = (call: AgentCallSpec & { callId: string; attempt: number }, input: I) => Promise<ProviderResult<O>>;

export type StoreOutput = (orgId: string, callId: string, attempt: number, raw: string) => Promise<StoredAgentOutput>;

export type AgentCallOutcome = { status: 'recorded'; callId: string } | { status: 'duplicate'; callId: string };

export class AgentCallInFlight extends Error {
  constructor(readonly idempotencyKey: string) {
    super(`agent call ${idempotencyKey} is in flight in another attempt`);
    this.name = 'AgentCallInFlight';
  }
}

export const idempotencyKey = (s: AgentCallSpec) => `${s.task}:${s.subjectType}/${s.subjectId}:${s.subjectVersion ?? '-'}:${s.inputHash}`;

export async function callAgent<O>(
  db: Db,
  orgId: string,
  spec: AgentCallSpec,
  provider: Provider<O>,
  record: (trx: Tx, output: O, callId: string) => Promise<void>,
  { staleAfterSeconds, storeOutput = storeAgentOutput }: { staleAfterSeconds: number; storeOutput?: StoreOutput }
): Promise<AgentCallOutcome> {
  const key = idempotencyKey(spec);

  // 1. Reserve.
  const reservation = await withTenant(db, orgId, async (trx) => {
    const taken = await trx
      .insertInto('agent_call')
      .values({
        org_id: orgId,
        company_id: spec.companyId,
        task: spec.task,
        subject_type: spec.subjectType,
        subject_id: spec.subjectId,
        subject_version: spec.subjectVersion,
        prompt_version: spec.promptVersion,
        provider: spec.provider,
        model: spec.model,
        input_hash: spec.inputHash,
        idempotency_key: key,
        status: 'reserved',
        attempts: 1,
      })
      .onConflict((oc) =>
        oc
          .columns(['org_id', 'idempotency_key'])
          .doUpdateSet((eb) => ({
            status: 'reserved',
            attempts: eb('agent_call.attempts', '+', 1),
            reserved_at: sql<Date>`now()`,
            error_kind: null,
            finished_at: null,
          }))
          .where((eb) =>
            eb.or([
              eb('agent_call.status', '=', 'failed'),
              eb.and([eb('agent_call.status', '=', 'reserved'), eb('agent_call.reserved_at', '<', sql<Date>`now() - make_interval(secs => ${staleAfterSeconds})`)]),
            ])
          )
      )
      .returning(['id', 'attempts'])
      .executeTakeFirst();
    if (taken) return { kind: 'call' as const, callId: taken.id, attempt: taken.attempts };
    const existing = await trx.selectFrom('agent_call').select(['id', 'status']).where('idempotency_key', '=', key).executeTakeFirstOrThrow();
    if (existing.status === 'succeeded') return { kind: 'duplicate' as const, callId: existing.id };
    throw new AgentCallInFlight(key);
  });
  if (reservation.kind === 'duplicate') return { status: 'duplicate', callId: reservation.callId };
  const { callId, attempt } = reservation;
  const mine = (trx: Tx) => trx.updateTable('agent_call').where('id', '=', callId).where('status', '=', 'reserved').where('attempts', '=', attempt);

  // 2. Call the provider, no transaction open.
  const started = Date.now();
  let result: ProviderResult<O>;
  let stored: StoredAgentOutput;
  try {
    result = await provider({ ...spec, callId, attempt });
    stored = await storeOutput(orgId, callId, attempt, result.raw);
  } catch (err) {
    await withTenant(db, orgId, (trx) =>
      mine(trx)
        .set({ status: 'failed', error_kind: err instanceof Error ? err.name : 'provider_error', latency_ms: Date.now() - started, finished_at: sql<Date>`now()` })
        .execute()
    );
    throw err; // pg-boss retries the job, which takes the failed reservation over
  }
  const latency = Date.now() - started;

  // 3. Record the result and enqueue the next job, together.
  return withTenant(db, orgId, async (trx): Promise<AgentCallOutcome> => {
    const recorded = await mine(trx)
      .set({
        status: 'succeeded',
        result: toJsonb(result.output),
        output_storage_key: stored.key,
        output_storage_version: stored.version,
        input_tokens: result.inputTokens,
        output_tokens: result.outputTokens,
        cost_micros: result.costMicros,
        latency_ms: latency,
        finished_at: sql<Date>`now()`,
      })
      .returning('id')
      .executeTakeFirst();
    if (!recorded) return { status: 'duplicate', callId }; // taken over by a newer attempt, which records
    // TODO(E03-T6): recordEvent(trx, …) for the finished agent call, in this transaction.
    await record(trx, result.output, callId);
    return { status: 'recorded', callId };
  });
}

export interface AgentJobSpec<P extends JobPayload, O, I = void> extends QueueSpec<P> {
  // Optional: reads what the call needs (the model input) in its own short
  // transaction, before the reservation. Its result goes to agent, provider
  // and handler; payloads stay ids only.
  load?: (trx: Tx, payload: P) => Promise<I>;
  agent: (payload: P, input: I) => AgentCallSpec;
  provider: CallProvider<O, I>;
  storeOutput?: StoreOutput; // default: object storage (storeAgentOutput)
  // Step 3, after processed_job was claimed: store what the output means and
  // send the next (orchestrator) job with its send(trx, …).
  handler: (trx: Tx, payload: P, output: O, job: JobContext & { callId: string }, input: I) => Promise<void>;
}

// An agent job: like defineJob, but its handler runs in step 3 of callAgent.
export function defineAgentJob<P extends JobPayload, O, I = void>(spec: AgentJobSpec<P, O, I>): JobDef<P> {
  return queueDef(spec, (db, job) => runAgentJob(db, spec, job));
}

async function runAgentJob<P extends JobPayload, O, I>(db: Db, spec: AgentJobSpec<P, O, I>, job: Job<unknown>): Promise<void> {
  const payload = spec.parse(job.data);
  const load = spec.load;
  const input = load ? await withTenant(db, payload.orgId, (trx) => load(trx, payload)) : (undefined as I);
  await callAgent(
    db,
    payload.orgId,
    spec.agent(payload, input),
    (call) => spec.provider(call, input),
    async (trx, output, callId) => {
      if (!(await claimJob(trx, spec.name, spec.key(payload), payload.orgId, job.id))) return;
      await spec.handler(trx, payload, output, { jobId: job.id, retryCount: job.retryCount, callId }, input);
    },
    { staleAfterSeconds: spec.expireInSeconds, ...(spec.storeOutput && { storeOutput: spec.storeOutput }) }
  );
}
