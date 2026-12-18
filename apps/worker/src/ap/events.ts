// The domain events that drive the AP pipeline (E10-T1). Each function records
// the event (domain_event, history only) and sends the job that handles it,
// in the caller's transaction (withTenant): the job exists if and only if the
// change that caused it commits. Callers are the API's human actions, the
// importers and the pipeline itself; these are the only places, with the case
// jobs, that enqueue pipeline work, and the only ones that enqueue agent jobs.

import { recordEvent } from '../../../../packages/db/src/audit.js';
import type { Tx } from '../../../../packages/db/src/tx.js';
import { decideCase, holdRejectedApproval, lastDecision, matchCase, newMatchRun, pairCase, REMATCHABLE } from './cases.js';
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
// input hash), so a duplicate event changes nothing. A case accepted in SEF is
// not re-matched (decided 2026-12-18): it only gets a warning event.
async function rematchSupplier(trx: Tx, orgId: string, supplierId: string, type: string): Promise<string[]> {
  await recordEvent(trx, type, { entity: 'supplier', id: supplierId }, {});
  const accepted = await trx.selectFrom('ap_case').select('id').where('supplier_id', '=', supplierId).where('state', '=', 'accepted_in_sef').orderBy('id').execute();
  for (const c of accepted) await recordEvent(trx, 'case.input_changed_after_acceptance', { entity: 'ap_case', id: c.id }, { cause: type });
  const cases = await trx.selectFrom('ap_case').select(['id', 'version']).where('supplier_id', '=', supplierId).where('state', 'in', REMATCHABLE).orderBy('id').execute();
  const ids: string[] = [];
  for (const c of cases) ids.push(await matchCase.send(trx, newMatchRun(orgId, c.id, c.version)));
  return ids;
}

// The company's decision policy changed (updateCompanyPolicy, in this
// transaction): its open cases are matched and decided again under the new
// policy version, so a lower approval limit or a warning made blocking
// applies to invoices not yet accepted or paid. Returns the job ids. A case
// whose decision the new version doesn't change gets the same decision again,
// logged with the new version. Like a changed input, an accepted_in_sef case
// is not re-matched and only gets a warning event; in_payment_batch, paid and
// closed cases are left alone.
export async function policyChanged(trx: Tx, { orgId, companyId, policyVersion }: Org & { companyId: string; policyVersion: number }): Promise<string[]> {
  const type = 'policy.changed';
  await recordEvent(trx, type, { entity: 'company', id: companyId }, { policyVersion });
  const accepted = await trx.selectFrom('ap_case').select('id').where('company_id', '=', companyId).where('state', '=', 'accepted_in_sef').orderBy('id').execute();
  for (const c of accepted) await recordEvent(trx, 'case.input_changed_after_acceptance', { entity: 'ap_case', id: c.id }, { cause: type, policyVersion });
  const cases = await trx.selectFrom('ap_case').select(['id', 'version']).where('company_id', '=', companyId).where('state', 'in', REMATCHABLE).orderBy('id').execute();
  const ids: string[] = [];
  for (const c of cases) ids.push(await matchCase.send(trx, newMatchRun(orgId, c.id, c.version)));
  return ids;
}

// A bookkeeper linked a corrected invoice / credit note to a held case or one
// rejected in SEF. Its reading then replaces the case's invoice (version + 1,
// case.pair).
export async function correctionLinked(trx: Tx, { orgId, caseId, documentId }: Org & { caseId: string; documentId: string }): Promise<string> {
  const c = await trx.selectFrom('ap_case').select(['id', 'state']).where('id', '=', caseId).executeTakeFirst();
  if (!c || (c.state !== 'held' && c.state !== 'rejected_in_sef')) {
    throw new Error(`case ${caseId}: a correction can only be linked to a held case or one rejected in SEF (it is ${c?.state ?? 'not found'})`);
  }
  await recordEvent(trx, 'correction.linked', { entity: 'ap_case', id: c.id }, { documentId });
  return extractInvoiceJob.send(trx, { orgId, documentId, correctsCaseId: c.id });
}

// An approver recorded an approval (the approval row is in this transaction):
// decide again on the case's last match run. Returns the job id, or null when
// there is nothing to decide. An approval never acts on a held case. A
// rejection of a needs_approval case holds it here, in this transaction
// (holdRejectedApproval: the one move into held that isn't decide()'s).
export async function approvalRecorded(trx: Tx, { orgId, approvalId }: Org & { approvalId: string }): Promise<string | null> {
  const a = await trx.selectFrom('approval').select(['id', 'case_id', 'case_version', 'decision', 'user_id', 'reason']).where('id', '=', approvalId).executeTakeFirstOrThrow();
  await recordEvent(trx, 'approval.recorded', { entity: 'ap_case', id: a.case_id }, { approvalId: a.id, decision: a.decision });
  if (a.decision === 'rejected') {
    await holdRejectedApproval(trx, a);
    return null;
  }
  const c = await trx.selectFrom('ap_case').select(['id', 'state', 'version']).where('id', '=', a.case_id).executeTakeFirst();
  if (!c || c.state !== 'needs_approval' || c.version !== a.case_version) return null;
  const last = await lastDecision(trx, c.id, c.version);
  if (!last?.match_run_id) return null;
  return decideCase.send(trx, { orgId, caseId: c.id, version: c.version, runId: last.match_run_id, inputHash: last.input_hash, approvalId: a.id });
}
