// The extract_price_list agent job (E07-T6), wired with an injected provider
// only: there is no provider adapter yet (E02-T2). Orchestrator code enqueues
// it for one stored price list with a PDF text layer (enqueueExtractPriceList,
// e.g. after an upload where the person chose the supplier). The handler
// checks the reading against the same text (checkPriceList) and stores every
// row with its problems as a proposal, with the agent_call_id. It sends no
// follow-up job and applies nothing: a person confirms the verified rows
// (confirmPriceListProposal), and only then are price-list lines created.
//
// Text PDFs only: a scan or photo has no pdf_text layer (OCR is E09-T2) and is
// not enqueued; Excel is not read. CSV price lists go through readPriceListCsv.

import { promptHash } from '../../../packages/agents/src/prompt.js';
import { extractPriceList } from '../../../packages/agents/src/tasks/extract_price_list.js';
import type { DocumentInput } from '../../../packages/agents/src/tasks/shared.js';
import { checkPriceList, type PriceListDoc } from '../../../packages/domain/src/documents.js';
import { loadPriceListText, recordPriceListProposal } from '../../../packages/db/src/repositories/priceListProposals.js';
import type { Tx } from '../../../packages/db/src/tx.js';
import { defineAgentJob, type CallProvider } from './agentCall.js';
import type { JobDef, JobPayload } from './defineJob.js';

export interface ExtractPriceListPayload extends JobPayload {
  companyId: string;
  documentId: string; // a stored price_list document with a pdf_text layer
  supplierId: string; // whose price list it is, chosen by the person who uploaded it
}

export function parseExtractPriceListPayload(data: unknown): ExtractPriceListPayload {
  const d = (data ?? {}) as Record<string, unknown>;
  for (const key of ['orgId', 'companyId', 'documentId', 'supplierId']) {
    if (typeof d[key] !== 'string') throw new TypeError('expected { orgId, companyId, documentId, supplierId }');
  }
  return { orgId: d.orgId as string, companyId: d.companyId as string, documentId: d.documentId as string, supplierId: d.supplierId as string };
}

// What the provider gets: the model input and its promptHash (E02-T4, so
// replay() accepts the stored answer).
export interface PriceListLoaded {
  input: DocumentInput;
  inputHash: string;
}

export async function loadPriceListInput(trx: Tx, documentId: string): Promise<PriceListLoaded | null> {
  const doc = await loadPriceListText(trx, documentId);
  if (!doc) return null;
  const input = { file: doc.file, text: doc.text };
  return { input, inputHash: promptHash(extractPriceList, input) };
}

export interface ExtractPriceListJobOptions {
  provider: CallProvider<PriceListDoc, PriceListLoaded>; // renders extractPriceList with loaded.input and returns the parsed answer
  providerName: string; // stored on agent_call
  model: string;
}

export const extractPriceListJob = ({ provider, providerName, model }: ExtractPriceListJobOptions): JobDef<ExtractPriceListPayload> =>
  defineAgentJob<ExtractPriceListPayload, PriceListDoc, PriceListLoaded>({
    name: 'agent.extract_price_list',
    parse: parseExtractPriceListPayload,
    key: (p) => p.documentId,
    retry: { limit: 3, backoff: { delaySeconds: 30, maxSeconds: 600 } },
    expireInSeconds: 300,
    deadLetter: 'agent.extract_price_list.dead',
    load: async (trx, p) => {
      const loaded = await loadPriceListInput(trx, p.documentId);
      if (!loaded) throw new Error(`document ${p.documentId} is not a price list with a PDF text layer`); // enqueueExtractPriceList checks this
      return loaded;
    },
    agent: (p, loaded) => ({
      companyId: p.companyId,
      task: extractPriceList.name,
      subjectType: 'document',
      subjectId: p.documentId,
      subjectVersion: null,
      promptVersion: extractPriceList.version,
      provider: providerName,
      model,
      inputHash: loaded.inputHash,
    }),
    provider,
    handler: async (trx, p, output, { callId }, loaded) => {
      const rows = checkPriceList(output, loaded.input.text);
      await recordPriceListProposal(trx, { documentId: p.documentId, supplierId: p.supplierId, agentCallId: callId, rows });
    },
  });

// Orchestrator side, inside the transaction that stored the document and its
// text. null when the document is not a price list with PDF text.
export async function enqueueExtractPriceList(
  trx: Tx,
  job: JobDef<ExtractPriceListPayload>,
  scope: { orgId: string; companyId: string; documentId: string; supplierId: string }
): Promise<string | null> {
  if (!(await loadPriceListText(trx, scope.documentId))) return null;
  return job.send(trx, scope);
}
