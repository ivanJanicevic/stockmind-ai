// The domain events that drive the AP pipeline (E10-T1). Each function records
// the event (domain_event, history only) and sends the job that handles it,
// in the caller's transaction (withTenant): the job exists if and only if the
// change that caused it commits. Callers are the API's human actions, the
// importers and the pipeline itself; these are the only places, with the case
// jobs, that enqueue pipeline work, and the only ones that enqueue agent jobs.

import { recordEvent } from '../../../../packages/db/src/audit.js';
import type { Tx } from '../../../../packages/db/src/tx.js';
import { decideCase, lastDecision, matchCase, newMatchRun, pairCase, REMATCHABLE } from './cases.js';
import { extractInvoiceJob, extractNoteJob } from './extract.js';

interface Org {
  orgId: string;
}

// A new document: invoices and delivery notes are read by their clerk.
// Returns the job id, or null when nothing reads this kind of document yet.
export async function documentReceived(trx: Tx, { orgId, documentId }: Org & { documentId: string }): Promise<string | null> {
  const doc = await trx.selectFrom('document').select(['id', 'kind']).where('id', '=', documentId).executeTakeFirstOrThrow();
  await recordEvent(trx, 'document.received', { entity: 'document', id: doc.id }, { kind: doc.kind });
  if (doc.kind === 'invoice') return extractInvoiceJob.send(trx, { orgId, documentId: doc.id, correctsCaseId: null });
  if (doc.kind === 'delivery_note') return extractNoteJob.send(trx, { orgId, documentId: doc.id });
  // TODO(E08-T3): SEF invoices are parsed from UBL by code, not read by an agent.
  // TODO(E09-T2): photos are classified and OCR'd first.
  // Corrected invoices and credit notes come in through correctionLinked.
  return null;
}

// Staff confirmed a receipt (our receiving record): pair it with its invoice.
export async function receiptConfirmed(trx: Tx, { orgId, receiptId }: Org & { receiptId: string }): Promise<string> {
  await recordEvent(trx, 'receipt.confirmed', { entity: 'receipt', id: receiptId }, {});
  return pairCase.send(trx, { orgId, side: 'receipt', receiptId });
}

// The supplier's agreed prices changed (for now its purchase_register_line
// rows; price lists in E07-T3): re-match its open cases.
export const priceListChanged = (trx: Tx, { orgId, supplierId }: Org & { supplierId: string }) => rematchSupplier(trx, orgId, supplierId, 'price_list.changed');

// A person confirmed the supplier's bank account: re-match its open cases.
export const supplierAccountConfirmed = (trx: Tx, { orgId, supplierId }: Org & { supplierId: string }) =>
  rematchSupplier(trx, orgId, supplierId, 'supplier_account.confirmed');

// One case.match per open case of the supplier; returns the job ids. A case
// whose inputs didn't change keeps its decision (the match job compares the
// input hash), so a duplicate event changes nothing.
async function rematchSupplier(trx: Tx, orgId: string, supplierId: string, type: string): Promise<string[]> {
  await recordEvent(trx, type, { entity: 'supplier', id: supplierId }, {});
  const cases = await trx.selectFrom('ap_case').select(['id', 'version']).where('supplier_id', '=', supplierId).where('state', 'in', REMATCHABLE).orderBy('id').execute();
  const ids: string[] = [];
  for (const c of cases) ids.push(await matchCase.send(trx, newMatchRun(orgId, c.id, c.version)));
  return ids;
}

// A bookkeeper linked a corrected invoice / credit note to a case rejected in
// SEF. Its reading then replaces the case's invoice (version + 1, case.pair).
export async function correctionLinked(trx: Tx, { orgId, caseId, documentId }: Org & { caseId: string; documentId: string }): Promise<string> {
  const c = await trx.selectFrom('ap_case').select(['id', 'state']).where('id', '=', caseId).executeTakeFirst();
  if (!c || c.state !== 'rejected_in_sef') throw new Error(`case ${caseId}: a correction can only be linked to a case rejected in SEF (it is ${c?.state ?? 'not found'})`);
  await recordEvent(trx, 'correction.linked', { entity: 'ap_case', id: c.id }, { documentId });
  return extractInvoiceJob.send(trx, { orgId, documentId, correctsCaseId: c.id });
}

// An approver recorded an approval (the approval row is in this transaction):
// decide again on the case's last match run. Returns the job id, or null when
// there is nothing to decide. An approval never acts on a held case, and a
// rejection changes nothing yet.
export async function approvalRecorded(trx: Tx, { orgId, approvalId }: Org & { approvalId: string }): Promise<string | null> {
  const a = await trx.selectFrom('approval').select(['id', 'case_id', 'case_version', 'decision']).where('id', '=', approvalId).executeTakeFirstOrThrow();
  await recordEvent(trx, 'approval.recorded', { entity: 'ap_case', id: a.case_id }, { approvalId: a.id, decision: a.decision });
  // TODO(E10 open row): whether a rejected approval moves the case to held; for now it stays needs_approval.
  if (a.decision !== 'approved') return null;
  const c = await trx.selectFrom('ap_case').select(['id', 'state', 'version']).where('id', '=', a.case_id).executeTakeFirst();
  if (!c || c.state !== 'needs_approval' || c.version !== a.case_version) return null;
  const last = await lastDecision(trx, c.id, c.version);
  if (!last?.match_run_id) return null;
  return decideCase.send(trx, { orgId, caseId: c.id, version: c.version, runId: last.match_run_id, inputHash: last.input_hash, approvalId: a.id });
}
