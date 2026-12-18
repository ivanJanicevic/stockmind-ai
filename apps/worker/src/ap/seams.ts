// The two pieces of the AP pipeline (E10-T1) that later tasks supply, and the
// defaults the worker runs with until then. Set them once at start-up with
// configurePipeline (the worker's main, or a test).
//
// - Provider (E02-T2): runs one agent task on a model. Until a real adapter
//   exists, every reading fails closed: the case goes to needs_manual_reading.
// - Pairer (E10-T2): finds the other half of an invoice / receipt pair. The
//   default is pairing by supplier PIB + delivery-note number (pairing.ts);
//   tests may inject another.

import type { AgentResult, AgentRunContext, AgentTask } from '../../../../packages/agents/src/runtime.js';
import type { InvoiceDoc } from '../../../../packages/domain/src/documents.js';
import { storeAgentOutput } from '../../../../packages/db/src/storage/agentOutputs.js';
import type { Tx } from '../../../../packages/db/src/tx.js';
import type { StoreOutput } from '../agentCall.js';
import { REFERENCE_PAIRING } from './pairing.js';

// One agent task on a model: an AgentRuntime's run (packages/agents), plus the
// model's full answer text for the call record. The output is parsed
// (task.parse) but not verified: the pipeline verifies readings itself against
// the stored text layer. Return a retryable error for a transient failure (the
// job retries, then gives up into manual reading) and a terminal one when the
// answer can't be used; throwing counts as retryable.
export type Provider = <I, O>(task: AgentTask<I, O>, input: I, ctx: AgentRunContext) => Promise<AgentResult<O> & { raw: string }>;

// TODO(E02-T2): replace with the real AgentRuntime adapter.
export const NO_PROVIDER: Provider = async () => ({
  ok: false,
  callId: '',
  raw: '',
  error: { kind: 'provider_unavailable', retryable: false, detail: 'no agent provider configured (E02-T2)' },
});

export interface InvoiceToPair {
  companyId: string;
  documentId: string;
  caseId: string | null; // the invoice's case when it already has one (awaiting_receipt)
  supplierId: string | null; // the supplier with the invoice's PIB, if known
  invoice: InvoiceDoc;
}

export interface ReceiptToPair {
  companyId: string;
  receiptId: string;
  supplierId: string;
}

// What pairing found for an invoice:
//   paired     its confirmed receipts, one or more, in the order the invoice
//              cites them (the first becomes ap_case.receipt_id);
//   none       nothing yet: the invoice waits in awaiting_receipt;
//   ambiguous  a person must pair it (awaiting_pairing); reason says why.
export type Pairing = { kind: 'paired'; receiptIds: string[] } | { kind: 'none' } | { kind: 'ambiguous'; reason: string };

// Both lookups run inside case.pair's transaction, under its per-company lock.
export interface Pairer {
  receiptsForInvoice(trx: Tx, invoice: InvoiceToPair): Promise<Pairing>;
  // The awaiting_receipt cases to pair again now that this receipt is
  // confirmed, the ones citing its number first.
  casesForReceipt(trx: Tx, receipt: ReceiptToPair): Promise<string[]>;
}

// Nothing pairs on its own: an invoice waits in awaiting_receipt and a
// receipt in awaiting_invoice. For tests.
export const NO_PAIRING: Pairer = {
  receiptsForInvoice: async () => ({ kind: 'none' }),
  casesForReceipt: async () => [],
};

let provider: Provider = NO_PROVIDER;
// undefined: REFERENCE_PAIRING, looked up on use (pairing.ts imports nothing
// from here at run time, but this keeps the default safe from import order).
let pairer: Pairer | undefined;
// Where the reading jobs store the raw answer (E02-T4): object storage unless
// a test injects a fake.
let storeOutput: StoreOutput = storeAgentOutput;

export function configurePipeline(deps: { provider?: Provider; pairer?: Pairer; storeOutput?: StoreOutput }): void {
  if (deps.provider) provider = deps.provider;
  if (deps.pairer) pairer = deps.pairer;
  if (deps.storeOutput) storeOutput = deps.storeOutput;
}

export const currentProvider = (): Provider => provider;
export const currentPairer = (): Pairer => pairer ?? REFERENCE_PAIRING;
export const currentStoreOutput = (): StoreOutput => storeOutput;

// The code version stored with every decision (decision_log.code_version), so
// a decision can be replayed. Set STOCKMIND_CODE_VERSION (the git sha) in deploys.
export const CODE_VERSION = process.env.STOCKMIND_CODE_VERSION?.trim() || 'dev';
