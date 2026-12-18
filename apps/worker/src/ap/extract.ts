// The two reading jobs of the AP pipeline (E10-T1): the Invoice Clerk and the
// Receiving Clerk read one document each, through the injected Provider
// (seams.ts), in the three steps of agentCall.ts. Code verifies the reading
// against the stored text layer and stores it as an extraction; the agent
// decides nothing and enqueues nothing.
//
// Only orchestrator code enqueues these (events.ts): one reading per document
// (the job key is the document id), at most AGENT_CALLS_PER_SUBJECT calls per
// document across prompt versions. How a reading ends:
//   parsed            extraction (verified, or failed with its problems) → next step
//   retryable error   the job retries (pg-boss backoff), at most retry.limit times
//   terminal error,   no extraction; the invoice's case goes to
//   budget, retries   needs_manual_reading (fail closed), where the
//   used up           bookkeeper enters the fields (manualReading.ts)

import { promptHash } from '../../../../packages/agents/src/prompt.js';
import type { AgentErrorKind, AgentResult, AgentRunContext, AgentTask } from '../../../../packages/agents/src/runtime.js';
import type { DocumentInput } from '../../../../packages/agents/src/tasks/shared.js';
import { extractInvoice } from '../../../../packages/agents/src/tasks/extract_invoice.js';
import { extractNote } from '../../../../packages/agents/src/tasks/extract_note.js';
import { verifyInvoice, verifyNote, type InvoiceDoc, type NoteDoc } from '../../../../packages/domain/src/documents.js';
import { recordEvent } from '../../../../packages/db/src/audit.js';
import { insertExtraction } from '../../../../packages/db/src/import/documents.js';
import type { TextLayer } from '../../../../packages/db/src/schema.js';
import type { Tx } from '../../../../packages/db/src/tx.js';
import { defineAgentJob, idempotencyKey, type CallProvider, type ProviderResult } from '../agentCall.js';
import type { Retry } from '../defineJob.js';
import { pairCase } from './cases.js';
import { parseExtractInvoice, parseExtractNote, type ExtractInvoicePayload, type ExtractNotePayload } from './payloads.js';
import { currentProvider, currentStoreOutput } from './seams.js';

export const AGENT_CALLS_PER_SUBJECT = 6;

const RETRY: Retry = { limit: 3, backoff: { delaySeconds: 10, maxSeconds: 300 } };
const LAYERS: TextLayer[] = ['ubl', 'pdf_text', 'ocr']; // as loadMatchInputs: the text the reading is verified against

export type ReadingFailure = AgentErrorKind | 'no_text';

// What a reading job records as the agent call's result (agent_call.result).
export type Reading<O> = { ok: true; value: O; model: string } | { ok: false; kind: ReadingFailure; detail: string };

interface Loaded {
  orgId: string;
  companyId: string;
  input: DocumentInput | null; // null: the document has no text layer yet
  inputHash: string;
  capped: boolean; // AGENT_CALLS_PER_SUBJECT reached by earlier calls
}

class RetryableAgentError extends Error {
  constructor(kind: string, detail: string) {
    super(detail);
    this.name = kind; // agent_call.error_kind
  }
}

async function loadDocument(trx: Tx, orgId: string, documentId: string, task: AgentTask<DocumentInput, unknown>): Promise<Loaded> {
  const doc = await trx.selectFrom('document').select(['id', 'company_id', 'original_name']).where('id', '=', documentId).executeTakeFirstOrThrow();
  const rows = await trx.selectFrom('document_text').select(['layer', 'text']).where('document_id', '=', doc.id).orderBy('line_no').execute();
  const layer = LAYERS.find((l) => rows.some((r) => r.layer === l));
  const input = layer
    ? {
        file: doc.original_name ?? doc.id,
        text: rows
          .filter((r) => r.layer === layer)
          .map((r) => r.text)
          .join('\n'),
      }
    : null;
  // promptHash (E02-T4), so replay() accepts the stored answer. A document with
  // no text layer yet is never sent; its call is keyed by the prompt of an
  // empty text, which changes once the text arrives.
  const inputHash = promptHash(task, input ?? { file: doc.original_name ?? doc.id, text: '' });
  const earlier = await trx
    .selectFrom('agent_call')
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .where('subject_type', '=', 'document')
    .where('subject_id', '=', doc.id)
    .where('task', '=', task.name)
    .where('input_hash', '<>', inputHash)
    .executeTakeFirstOrThrow();
  return { orgId, companyId: doc.company_id, input, inputHash, capped: Number(earlier.n) >= AGENT_CALLS_PER_SUBJECT };
}

// raw is the model's full answer text (ProviderResult.raw, E02-T4); callAgent
// stores it through the job's storeOutput (seams.ts).
function providerResult<O>(output: Reading<O>, raw: string, usage?: { inputTokens: number; outputTokens: number; costMicros: number }): ProviderResult<Reading<O>> {
  const result = {
    output,
    raw,
    inputTokens: usage?.inputTokens ?? null,
    outputTokens: usage?.outputTokens ?? null,
    costMicros: usage ? BigInt(Math.round(usage.costMicros)) : null,
  };
  return result;
}

function readWith<O>(task: AgentTask<DocumentInput, O>): CallProvider<Reading<O>, Loaded> {
  return async (call, loaded) => {
    const failed = (kind: ReadingFailure, detail: string, raw = '') => providerResult<O>({ ok: false, kind, detail }, raw);
    if (!loaded.input) return failed('no_text', 'the document has no text layer yet'); // TODO(E09-T2): OCR first
    if (loaded.capped) return failed('budget_exceeded', `${AGENT_CALLS_PER_SUBJECT} ${task.name} calls for this document already`);
    // TODO(E02-T3): the per-organization monthly budget (ai_budget) as a circuit breaker.
    const ctx: AgentRunContext = { orgId: loaded.orgId, companyId: loaded.companyId, subjectId: call.subjectId, idempotencyKey: idempotencyKey(call) };
    const lastAttempt = call.attempt > RETRY.limit;
    let answer: AgentResult<O> & { raw: string };
    try {
      answer = await currentProvider()(task, loaded.input, ctx);
    } catch (err) {
      if (!lastAttempt) throw err;
      return failed('provider_unavailable', err instanceof Error ? err.message : String(err));
    }
    if (answer.ok) return providerResult<O>({ ok: true, value: answer.output, model: answer.model }, answer.raw, { ...answer.usage, costMicros: answer.costMicros });
    if (answer.error.retryable && !lastAttempt) throw new RetryableAgentError(answer.error.kind, answer.error.detail);
    return failed(answer.error.kind, answer.error.detail, answer.raw);
  };
}

const agentSpec = (task: AgentTask<DocumentInput, unknown>) => (p: { documentId: string }, loaded: Loaded) => ({
  companyId: loaded.companyId,
  task: task.name,
  subjectType: 'document',
  subjectId: p.documentId,
  subjectVersion: null,
  promptVersion: task.version,
  provider: 'agent_runtime', // TODO(E02-T2): the adapter's provider; the model it routed to is in the result
  model: task.route,
  inputHash: loaded.inputHash,
});

async function readingFailed(trx: Tx, documentId: string, callId: string, task: string, reading: Extract<Reading<unknown>, { ok: false }>): Promise<void> {
  await trx.updateTable('agent_call').set({ error_kind: reading.kind }).where('id', '=', callId).execute();
  await recordEvent(trx, 'reading.failed', { entity: 'document', id: documentId }, { task, kind: reading.kind, detail: reading.detail });
}

export const extractInvoiceJob = defineAgentJob<ExtractInvoicePayload, Reading<InvoiceDoc>, Loaded>({
  name: 'document.extract_invoice',
  parse: parseExtractInvoice,
  key: (p) => p.documentId,
  retry: RETRY,
  expireInSeconds: 300,
  deadLetter: 'document.extract_invoice.dead',
  load: (trx, p) => loadDocument(trx, p.orgId, p.documentId, extractInvoice),
  agent: agentSpec(extractInvoice),
  provider: readWith(extractInvoice),
  storeOutput: (orgId, callId, attempt, raw) => currentStoreOutput()(orgId, callId, attempt, raw),
  handler: async (trx, p, reading, { callId }, loaded) => {
    const pair = { orgId: p.orgId, side: 'invoice' as const, documentId: p.documentId, correctsCaseId: p.correctsCaseId };
    if (!reading.ok || !loaded.input) {
      if (!reading.ok) await readingFailed(trx, p.documentId, callId, extractInvoice.name, reading);
      await pairCase.send(trx, { ...pair, extractionId: null });
      return;
    }
    const problems = verifyInvoice(reading.value, loaded.input.text);
    const extractionId = await insertExtraction(trx, p.orgId, p.documentId, { method: 'llm', kind: 'invoice', payload: reading.value, problems, agentCallId: callId });
    await recordEvent(trx, problems.length ? 'extraction.failed' : 'extraction.verified', { entity: 'document', id: p.documentId }, { extractionId, problems });
    await pairCase.send(trx, { ...pair, extractionId });
  },
});

export const extractNoteJob = defineAgentJob<ExtractNotePayload, Reading<NoteDoc>, Loaded>({
  name: 'document.extract_note',
  parse: parseExtractNote,
  key: (p) => p.documentId,
  retry: RETRY,
  expireInSeconds: 300,
  deadLetter: 'document.extract_note.dead',
  load: (trx, p) => loadDocument(trx, p.orgId, p.documentId, extractNote),
  agent: agentSpec(extractNote),
  provider: readWith(extractNote),
  storeOutput: (orgId, callId, attempt, raw) => currentStoreOutput()(orgId, callId, attempt, raw),
  handler: async (trx, p, reading, { callId }, loaded) => {
    if (!reading.ok || !loaded.input) {
      if (!reading.ok) await readingFailed(trx, p.documentId, callId, extractNote.name, reading);
      // Staff enter the note's fields by hand (enterReading, E10-T6), then the receipt (E09-T3).
      return;
    }
    const problems = verifyNote(reading.value, loaded.input.text);
    const extractionId = await insertExtraction(trx, p.orgId, p.documentId, { method: 'llm', kind: 'delivery_note', payload: reading.value, problems, agentCallId: callId });
    await recordEvent(trx, problems.length ? 'extraction.failed' : 'extraction.verified', { entity: 'document', id: p.documentId }, { extractionId, problems });
    // TODO(E09-T3): pre-fill a draft receipt from the verified lines for staff
    // to confirm; receiptConfirmed (events.ts) then pairs it. The receipt, not
    // this reading, is what the invoice is matched against.
  },
});
