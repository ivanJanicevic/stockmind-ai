// Claims and hold explanations (E10-T5): two agent jobs that case.decide
// starts for a case it held, once per case version.
//
//   case.explain_hold  explain_hold: 1–3 sentences for the owner on why the
//                      invoice is held, citing the failed checks. Stored in
//                      hold_explanation; without one the case shows the plain
//                      list of failed checks.
//   case.draft_claim   draft_claim: a Serbian complaint to the supplier, signed
//                      with the company name from the database. Only when our
//                      own reading verified (no failed *_sources check) and the
//                      supplier is known, as the prototype's completePair: the
//                      supplier only gets a claim for real discrepancies.
//                      Stored in claim as a draft with its sources. Nothing
//                      here sends it: a bookkeeper edits and sends it and
//                      records claim.sent_at / sent_by (MVP: mailto or copy).
//
// Both answers go through their task's verify (unsourcedFigures against the
// failed checks and the documents); failing text is not stored, only recorded
// on the call and as an event. Agents decide nothing and enqueue nothing.
//
// Once per case version: case.decide sends a job only if no call of the task
// exists for the version (writtenFor), and the job checks again before calling
// the model (a held case can be re-matched and held again within a version).
// A skipped call (result kind 'skipped': the case moved on before the job ran,
// or an earlier call covers the version) doesn't count. claim and
// hold_explanation are unique per case version as the last guard (migration
// 20261218_e10t5_claims_explanations).

import { createHash } from 'node:crypto';

import { sql } from 'kysely';

import { promptHash } from '../../../../packages/agents/src/prompt.js';
import type { AgentErrorKind, AgentResult, AgentRunContext, AgentTask } from '../../../../packages/agents/src/runtime.js';
import { draftClaim, type ClaimInput } from '../../../../packages/agents/src/tasks/draft_claim.js';
import { explainHold, type ExplainHoldInput, type HoldCheck, type HoldExplanation } from '../../../../packages/agents/src/tasks/explain_hold.js';
import type { Check } from '../../../../packages/domain/src/ap.js';
import type { Verification } from '../../../../packages/domain/src/parsing.js';
import type { SourceRef } from '../../../../packages/domain/src/sources.js';
import { recordEvent } from '../../../../packages/db/src/audit.js';
import { sourceRefs, toJsonb } from '../../../../packages/db/src/codec.js';
import { loadMatchInputs } from '../../../../packages/db/src/repositories/matchInputs.js';
import type { Tx } from '../../../../packages/db/src/tx.js';
import { defineAgentJob, idempotencyKey, type CallProvider, type ProviderResult } from '../agentCall.js';
import type { Retry } from '../defineJob.js';
import { parseHeld, type HeldPayload } from './payloads.js';
import { currentProvider, currentStoreOutput } from './seams.js';

const RETRY: Retry = { limit: 3, backoff: { delaySeconds: 10, maxSeconds: 300 } };
const SKIPPED = 'skipped';

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

// Our own reading verified: no failed invoice_sources / note_sources check.
export const ownReadingVerified = (checks: readonly Pick<Check, 'name' | 'ok'>[]) => checks.every((x) => x.ok || !x.name.endsWith('_sources'));

// The tenant's sign-off on a claim. DRAFT FOR REVIEW (E10 risk), like the
// draft_claim template: a pilot bookkeeper confirms the wording.
export const claimSignature = (companyName: string) => `Računovodstvo, ${companyName}`;

// What a writing job records as the agent call's result (agent_call.result).
export type Writing<O> = { ok: true; value: O; model: string } | { ok: false; kind: AgentErrorKind | typeof SKIPPED; detail: string };

interface FailedCheck extends HoldCheck {
  sources: SourceRef[]; // the check_result row, then the check's own sources
}

interface Loaded<I> {
  orgId: string;
  companyId: string;
  input: I | null; // null: skip the call, for the reason in `skip`
  skip: string;
  failed: FailedCheck[];
  documents: SourceRef[]; // claim: the invoice, the delivery note and the supplier record
  toEmail: string;
  inputHash: string;
}

// A call of this task for this case version that wasn't skipped (other than
// the one with input hash `otherThan`). Skips are read from the stored result:
// a skipped job whose key was already processed records no error_kind.
export async function writtenFor(trx: Tx, task: string, caseId: string, version: number, otherThan?: string): Promise<boolean> {
  let q = trx
    .selectFrom('agent_call')
    .select('id')
    .where('task', '=', task)
    .where('subject_type', '=', 'ap_case')
    .where('subject_id', '=', caseId)
    .where('subject_version', '=', version)
    .where(sql<boolean>`coalesce(result ->> 'kind', '') <> ${SKIPPED}`);
  if (otherThan) q = q.where('input_hash', '<>', otherThan);
  return (await q.limit(1).executeTakeFirst()) !== undefined;
}

type HeldCase = { id: string; company_id: string; invoice_no: string | null; supplier_id: string | null };

// The case and the failed blocking checks of the decided run, or why the job
// has nothing to do: the case is no longer held on that run.
async function heldOn(trx: Tx, p: HeldPayload): Promise<{ c: HeldCase; failed: FailedCheck[]; readingOk: boolean; skip: string }> {
  const c = await trx.selectFrom('ap_case').select(['id', 'company_id', 'state', 'version', 'invoice_no', 'supplier_id']).where('id', '=', p.caseId).executeTakeFirstOrThrow();
  const none = (skip: string) => ({ c, failed: [], readingOk: false, skip });
  if (c.version !== p.version || c.state !== 'held') return none(`the case is no longer held at version ${p.version}`);
  const last = await trx
    .selectFrom('decision_log')
    .select(['decision', 'match_run_id'])
    .where('case_id', '=', c.id)
    .where('case_version', '=', c.version)
    .orderBy('decided_at', 'desc')
    .orderBy('id', 'desc')
    .limit(1)
    .executeTakeFirst();
  if (last?.decision !== 'held' || last.match_run_id !== p.runId) return none(`the case is no longer held on match run ${p.runId}`);
  const rows = await trx.selectFrom('check_result').selectAll().where('match_run_id', '=', p.runId).where('case_id', '=', c.id).orderBy('ordinal').orderBy('created_at').orderBy('id').execute();
  const failed: FailedCheck[] = rows
    .filter((r) => r.blocking && !r.ok)
    .map((r): FailedCheck => ({
      name: r.name,
      detail: r.detail,
      impactRsd: r.impact,
      sources: [{ locator: { kind: 'row', table: 'check_result', id: r.id } }, ...sourceRefs(r.sources, `check_result ${r.id}`)],
    }));
  if (!failed.length) return none('no failed blocking check');
  return { c, failed, readingOk: ownReadingVerified(rows), skip: '' };
}

const plain = (failed: FailedCheck[]): HoldCheck[] => failed.map(({ name, detail, impactRsd }) => ({ name, detail, impactRsd }));

function skipped<I>(p: HeldPayload, c: HeldCase, reason: string): Loaded<I> {
  return {
    orgId: p.orgId,
    companyId: c.company_id,
    input: null,
    skip: reason,
    failed: [],
    documents: [],
    toEmail: '',
    inputHash: sha256(`${SKIPPED}:${p.caseId}:${p.version}:${p.runId}:${reason}`),
  };
}

// The loaded input, or a skip when an earlier call of the task covers this version.
async function onlyOnce<I>(trx: Tx, task: AgentTask<I, unknown>, p: HeldPayload, c: HeldCase, loaded: Loaded<I>): Promise<Loaded<I>> {
  if (await writtenFor(trx, task.name, p.caseId, p.version, loaded.inputHash)) return skipped(p, c, `${task.name} already ran for version ${p.version}`);
  return loaded;
}

async function loadExplanation(trx: Tx, p: HeldPayload): Promise<Loaded<ExplainHoldInput>> {
  const { c, failed, skip } = await heldOn(trx, p);
  if (skip) return skipped(p, c, skip);
  const supplier = c.supplier_id ? await trx.selectFrom('supplier').select('name').where('id', '=', c.supplier_id).executeTakeFirst() : undefined;
  const input: ExplainHoldInput = { invoiceNo: c.invoice_no ?? '', supplier: supplier?.name ?? '', failedChecks: plain(failed) };
  return onlyOnce(trx, explainHold, p, c, { orgId: p.orgId, companyId: c.company_id, input, skip: '', failed, documents: [], toEmail: '', inputHash: promptHash(explainHold, input) });
}

async function loadClaim(trx: Tx, p: HeldPayload): Promise<Loaded<ClaimInput>> {
  const { c, failed, readingOk, skip } = await heldOn(trx, p);
  if (skip) return skipped(p, c, skip);
  // If our own reading can't be verified, a person re-checks the documents.
  if (!readingOk) return skipped(p, c, 'our own reading failed verification');
  const match = await loadMatchInputs(trx, c.id);
  const s = match?.supplier;
  if (!match || !s) return skipped(p, c, 'the supplier is not known');
  const company = await trx.selectFrom('company').select('name').where('id', '=', c.company_id).executeTakeFirstOrThrow();
  const input: ClaimInput = {
    signature: claimSignature(company.name),
    invoiceText: match.invoice.text,
    noteText: match.receipt.text,
    failedChecks: plain(failed),
    supplier: { naziv: s.naziv, email: s.email, telefon: s.telefon },
  };
  const documents = [match.invoice.ref, match.receipt.ref, s.source];
  return onlyOnce(trx, draftClaim, p, c, { orgId: p.orgId, companyId: c.company_id, input, skip: '', failed, documents, toEmail: s.email, inputHash: promptHash(draftClaim, input) });
}

function providerResult<O>(output: Writing<O>, raw: string, usage?: { inputTokens: number; outputTokens: number; costMicros: number }): ProviderResult<Writing<O>> {
  return {
    output,
    raw,
    inputTokens: usage?.inputTokens ?? null,
    outputTokens: usage?.outputTokens ?? null,
    costMicros: usage ? BigInt(Math.round(usage.costMicros)) : null,
  };
}

class RetryableAgentError extends Error {
  constructor(kind: string, detail: string) {
    super(detail);
    this.name = kind; // agent_call.error_kind
  }
}

// As the reading jobs (extract.ts), except that a skipped job never calls the model.
function writeWith<I, O>(task: AgentTask<I, O>): CallProvider<Writing<O>, Loaded<I>> {
  return async (call, loaded) => {
    if (!loaded.input) return providerResult<O>({ ok: false, kind: SKIPPED, detail: loaded.skip }, '');
    // TODO(E02-T3): the per-organization monthly budget (ai_budget) as a circuit breaker.
    const ctx: AgentRunContext = { orgId: loaded.orgId, companyId: loaded.companyId, subjectId: call.subjectId, idempotencyKey: idempotencyKey(call) };
    const lastAttempt = call.attempt > RETRY.limit;
    let answer: AgentResult<O> & { raw: string };
    try {
      answer = await currentProvider()(task, loaded.input, ctx);
    } catch (err) {
      if (!lastAttempt) throw err;
      return providerResult<O>({ ok: false, kind: 'provider_unavailable', detail: err instanceof Error ? err.message : String(err) }, '');
    }
    if (answer.ok) return providerResult<O>({ ok: true, value: answer.output, model: answer.model }, answer.raw, { ...answer.usage, costMicros: answer.costMicros });
    if (answer.error.retryable && !lastAttempt) throw new RetryableAgentError(answer.error.kind, answer.error.detail);
    return providerResult<O>({ ok: false, kind: answer.error.kind, detail: answer.error.detail }, answer.raw);
  };
}

const agentSpec =
  <I>(task: AgentTask<I, unknown>) =>
  (p: HeldPayload, loaded: Loaded<I>) => ({
    companyId: loaded.companyId,
    task: task.name,
    subjectType: 'ap_case',
    subjectId: p.caseId,
    subjectVersion: p.version,
    promptVersion: task.version,
    provider: 'agent_runtime', // TODO(E02-T2): the adapter's provider; the model it routed to is in the result
    model: task.route,
    inputHash: loaded.inputHash,
  });

// The answer if it may be stored. Otherwise records why on the call
// (agent_call.error_kind) and as an event, and returns null.
async function accepted<I, O>(trx: Tx, task: AgentTask<I, O>, p: HeldPayload, callId: string, out: Writing<O>, input: I | null): Promise<O | null> {
  const problems = !out.ok ? [out.detail] : input ? (task.verify?.(out.value, input) ?? []) : ['no input'];
  if (out.ok && !problems.length) return out.value;
  const kind = out.ok ? 'verification_failed' : out.kind;
  await trx.updateTable('agent_call').set({ error_kind: kind }).where('id', '=', callId).execute();
  await recordEvent(trx, `${task.name}.${kind === SKIPPED ? 'skipped' : 'rejected'}`, { entity: 'ap_case', id: p.caseId }, { version: p.version, runId: p.runId, kind, problems });
  return null;
}

export const explainHoldJob = defineAgentJob<HeldPayload, Writing<HoldExplanation>, Loaded<ExplainHoldInput>>({
  name: 'case.explain_hold',
  parse: (data) => parseHeld(data, 'case.explain_hold'),
  key: (p) => `${p.caseId}:${p.version}:${p.runId}`,
  retry: RETRY,
  expireInSeconds: 300,
  deadLetter: 'case.explain_hold.dead',
  load: loadExplanation,
  agent: agentSpec(explainHold),
  provider: writeWith(explainHold),
  storeOutput: (orgId, callId, attempt, raw) => currentStoreOutput()(orgId, callId, attempt, raw),
  handler: async (trx, p, out, { callId }, loaded) => {
    const value = await accepted(trx, explainHold, p, callId, out, loaded.input);
    if (!value) return;
    const cited = new Set(value.checks);
    const row = await trx
      .insertInto('hold_explanation')
      .values({
        org_id: p.orgId,
        case_id: p.caseId,
        case_version: p.version,
        match_run_id: p.runId,
        text: value.text,
        checks: [...cited],
        sources: toJsonb(loaded.failed.filter((f) => cited.has(f.name)).flatMap((f) => f.sources)),
        agent_call_id: callId,
      })
      .onConflict((oc) => oc.columns(['org_id', 'case_id', 'case_version']).doNothing())
      .returning('id')
      .executeTakeFirst();
    if (row) await recordEvent(trx, 'hold.explained', { entity: 'ap_case', id: p.caseId }, { version: p.version, explanationId: row.id });
  },
});

// Stores the draft only: status 'draft', no sent_at. Sending is a person's action.
export const draftClaimJob = defineAgentJob<HeldPayload, Writing<Verification>, Loaded<ClaimInput>>({
  name: 'case.draft_claim',
  parse: (data) => parseHeld(data, 'case.draft_claim'),
  key: (p) => `${p.caseId}:${p.version}:${p.runId}`,
  retry: RETRY,
  expireInSeconds: 300,
  deadLetter: 'case.draft_claim.dead',
  load: loadClaim,
  agent: agentSpec(draftClaim),
  provider: writeWith(draftClaim),
  storeOutput: (orgId, callId, attempt, raw) => currentStoreOutput()(orgId, callId, attempt, raw),
  handler: async (trx, p, out, { callId }, loaded) => {
    const value = await accepted(trx, draftClaim, p, callId, out, loaded.input);
    if (!value) return;
    const row = await trx
      .insertInto('claim')
      .values({
        org_id: p.orgId,
        case_id: p.caseId,
        case_version: p.version,
        status: 'draft',
        to_email: loaded.toEmail,
        subject: value.subject,
        body: value.body,
        sources: toJsonb([...loaded.documents, ...loaded.failed.flatMap((f) => f.sources)]),
        agent_call_id: callId,
      })
      .onConflict((oc) => oc.columns(['org_id', 'case_id', 'case_version']).where('agent_call_id', 'is not', null).doNothing())
      .returning('id')
      .executeTakeFirst();
    if (row) await recordEvent(trx, 'claim.drafted', { entity: 'ap_case', id: p.caseId }, { version: p.version, claimId: row.id });
  },
});
