// The case jobs of the AP pipeline (E10-T1): pair, match, decide. They port
// the prototype's completePair / afterCase guards (src/index.ts) onto the
// ap_case state machine: the case state and the jobs' keys replace the
// in-memory answered / invoiceIn / noteIn flags.
//
//   extract_invoice ─► case.pair ─► case.match ─► case.decide
//   receipt.confirmed ─┘    (input changed) ─┘   approval.recorded ─┘
//   pair.confirmed (a person: confirmPair) ─┘
//
// case.pair pairs by reference through the Pairer (seams.ts, pairing.ts):
// supplier PIB + delivery-note number. A pair that isn't clear waits for a
// person in awaiting_pairing.
//
// Every job locks what it changes, reads the database, writes its results and
// sends the next job in one transaction (pg-boss is the outbox, plan D6).
// Only case.decide, through the domain's decide(), moves a case into held,
// needs_approval or ready. The one exception is an approver's explicit
// rejection (holdRejectedApproval): a person, not code, holds the case.
// No case job calls an agent; case.decide only enqueues the hold's explanation
// and claim draft (claims.ts), and the approvers' notification (notify/jobs.ts).

import { createHash, randomUUID } from 'node:crypto';

import { sql } from 'kysely';

import { blockingFailures, decide, matchInvoice, matchTwoWay, type Check, type Decision, type Policy } from '../../../../packages/domain/src/ap.js';
import { CASE_TRANSITIONS, transition, type CaseEvent, type CaseFrom, type CaseState } from '../../../../packages/domain/src/caseState.js';
import type { InvoiceDoc } from '../../../../packages/domain/src/documents.js';
import { sumMinor, type Minor } from '../../../../packages/domain/src/money.js';
import { audit, recordEvent } from '../../../../packages/db/src/audit.js';
import { sourceRefs, toJsonb } from '../../../../packages/db/src/codec.js';
import { loadMatchInputs, loadTwoWayInputs } from '../../../../packages/db/src/repositories/matchInputs.js';
import { addCaseReceipts, receiptUse } from '../../../../packages/db/src/repositories/pairing.js';
import type { CaseMatchType } from '../../../../packages/db/src/schema.js';
import { accountSeenOnInvoice } from '../../../../packages/db/src/repositories/suppliers.js';
import type { Tx } from '../../../../packages/db/src/tx.js';
import { draftClaim } from '../../../../packages/agents/src/tasks/draft_claim.js';
import { explainHold } from '../../../../packages/agents/src/tasks/explain_hold.js';
import { casTransition } from '../casTransition.js';
import { defineJob, type Retry } from '../defineJob.js';
import { approvalRequestedJob } from '../notify/jobs.js';
import { draftClaimJob, explainHoldJob, ownReadingVerified, writtenFor } from './claims.js';
import { parseDecide, parseMatch, parsePair, type MatchPayload, type PairPayload } from './payloads.js';
import { CODE_VERSION, currentPairer } from './seams.js';

const RETRY: Retry = { limit: 5, backoff: { delaySeconds: 2, maxSeconds: 60 } };

// States a changed input re-matches from (input_changed), plus matching itself
// (a run in flight is superseded by a newer one). accepted_in_sef is not one:
// a changed input on an accepted case only records a warning (events.ts).
export const REMATCHABLE: CaseState[] = [
  'matching',
  ...(Object.keys(CASE_TRANSITIONS) as CaseFrom[]).filter((s): s is CaseState => s !== 'new' && CASE_TRANSITIONS[s].input_changed !== undefined),
];

export const newMatchRun = (orgId: string, caseId: string, version: number): MatchPayload => ({ orgId, caseId, version, runId: randomUUID() });

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const day = (value: string) => (/^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null);

function initialState(event: CaseEvent): CaseState {
  const next = transition('new', event);
  if (!next.ok) throw new Error(next.error);
  return next.state;
}

export const lockCase = (trx: Tx, caseId: string) => trx.selectFrom('ap_case').selectAll().where('id', '=', caseId).forUpdate().executeTakeFirst();

// One pairing at a time per company, so an invoice and its receipt arriving
// together can't both open a case.
const lockPairing = (trx: Tx, companyId: string) => sql`select pg_advisory_xact_lock(hashtextextended(${`case.pair:${companyId}`}::text, 0))`.execute(trx);

export const lastDecision = (trx: Tx, caseId: string, version: number) =>
  trx
    .selectFrom('decision_log')
    .select(['decision', 'match_run_id', 'input_hash', 'policy', 'policy_version', 'amount', 'code_version'])
    .where('case_id', '=', caseId)
    .where('case_version', '=', version)
    .orderBy('decided_at', 'desc')
    .orderBy('id', 'desc')
    .limit(1)
    .executeTakeFirst();

async function invoiceReading(trx: Tx, extractionId: string): Promise<InvoiceDoc> {
  const e = await trx.selectFrom('extraction').select(['payload_kind', 'payload']).where('id', '=', extractionId).executeTakeFirstOrThrow();
  if (e.payload_kind !== 'invoice') throw new Error(`extraction ${extractionId} is not an invoice reading`);
  return e.payload as InvoiceDoc;
}

// The ap_case columns an invoice reading fills. register_no keys the agreed
// lines; a correction keeps the original's (linkCorrection).
async function invoiceColumns(trx: Tx, companyId: string, documentId: string, extractionId: string, invoice: InvoiceDoc) {
  const supplier = await trx
    .selectFrom('supplier')
    .select('id')
    .where('company_id', '=', companyId)
    .where('pib', '=', invoice.supplierPib.value.trim())
    .orderBy('valid_from', 'desc')
    .executeTakeFirst();
  return {
    supplier_id: supplier?.id ?? null,
    invoice_document_id: documentId,
    invoice_extraction_id: extractionId,
    invoice_no: invoice.invoiceNumber.value,
    amount: invoice.totalAmount.value,
    issue_date: day(invoice.issueDate.value),
    due_date: day(invoice.dueDate.value),
  };
}

async function createCase(
  trx: Tx,
  scope: { orgId: string; companyId: string },
  event: CaseEvent,
  columns: { supplier_id?: string | null; invoice_document_id?: string; invoice_extraction_id?: string; invoice_no?: string; register_no?: string; amount?: InvoiceDoc['totalAmount']['value']; issue_date?: string | null; due_date?: string | null; receipt_id?: string; location_id?: string },
  matchType: CaseMatchType = 'three_way'
): Promise<string> {
  const state = initialState(event);
  const { id } = await trx
    .insertInto('ap_case')
    .values({ org_id: scope.orgId, company_id: scope.companyId, match_type: matchType, state, ...columns })
    .returning('id')
    .executeTakeFirstOrThrow();
  await recordEvent(trx, 'case.created', { entity: 'ap_case', id }, { event, state });
  return id;
}

// ── case.pair ──────────────────────────────────────────────────────────────

export const pairCase = defineJob<PairPayload>({
  name: 'case.pair',
  parse: parsePair,
  key: (p) => (p.side === 'invoice' ? `invoice:${p.documentId}:${p.extractionId ?? 'unread'}` : `receipt:${p.receiptId}`),
  retry: RETRY,
  expireInSeconds: 60,
  deadLetter: 'case.pair.dead',
  handler: (trx, p) => (p.side === 'invoice' ? pairInvoice(trx, p) : pairReceipt(trx, p)),
});

async function pairInvoice(trx: Tx, p: Extract<PairPayload, { side: 'invoice' }>): Promise<void> {
  const doc = await trx.selectFrom('document').select(['id', 'company_id']).where('id', '=', p.documentId).executeTakeFirstOrThrow();
  await lockPairing(trx, doc.company_id);
  if (p.correctsCaseId) return linkCorrection(trx, p, p.correctsCaseId);
  // One case per invoice document: a later reading of it is a re-read.
  const existing = await trx.selectFrom('ap_case').selectAll().where('invoice_document_id', '=', doc.id).forUpdate().executeTakeFirst();
  if (existing) return rereadCase(trx, p, existing);
  const scope = { orgId: p.orgId, companyId: doc.company_id };

  if (p.extractionId === null) {
    // The agent couldn't read it (terminal error, budget): fail closed. The
    // bookkeeper enters the fields (enterReading, E10-T6), see rereadCase.
    await createCase(trx, scope, 'reading_failed', { invoice_document_id: doc.id });
    return;
  }

  // A reading that failed verification still goes on: invoice_sources fails,
  // so decide() holds it, and no claim is drafted (E10-T5).
  const invoice = await invoiceReading(trx, p.extractionId);
  const read = await invoiceColumns(trx, doc.company_id, doc.id, p.extractionId, invoice);
  const columns = { ...read, register_no: read.invoice_no };
  // A supplier marked two-way / recurring (rent, utilities) delivers nothing
  // to receive: the invoice goes straight to matching against its recurring
  // expense (E10-T3).
  const supplier = columns.supplier_id ? await trx.selectFrom('supplier').select('match_type').where('id', '=', columns.supplier_id).executeTakeFirstOrThrow() : undefined;
  if (supplier?.match_type === 'two_way_recurring') {
    const caseId = await createCase(trx, scope, 'invoice_two_way', columns, 'two_way_recurring');
    await matchCase.send(trx, newMatchRun(p.orgId, caseId, 1));
    return;
  }
  const pairing = await currentPairer().receiptsForInvoice(trx, { companyId: doc.company_id, documentId: doc.id, caseId: null, supplierId: columns.supplier_id, invoice });
  if (pairing.kind === 'paired') {
    await pairNewInvoice(trx, scope, columns, pairing.receiptIds);
    return;
  }
  const caseId = await createCase(trx, scope, 'invoice_awaiting_receipt', columns);
  if (pairing.kind === 'ambiguous') await needsPairing(trx, caseId, 1, pairing.reason);
}

// A new invoice with its receipts. A receipt confirmed before the invoice
// has its own case waiting (awaiting_invoice): the first such case, in the
// invoice's receipt order, takes the invoice (document_paired); otherwise a
// new case is opened (invoice_paired). Other waiting receipt cases are merged
// into it.
async function pairNewInvoice(trx: Tx, scope: { orgId: string; companyId: string }, columns: CaseColumns, receiptIds: string[]): Promise<void> {
  const receipts = await confirmedReceipts(trx, scope.companyId, receiptIds);
  const waiting = await receiptOnlyCases(trx, receiptIds);
  const target = receiptIds.map((id) => waiting.find((w) => w.receipt_id === id)).find((w) => w !== undefined);
  if (target) {
    await trx.updateTable('ap_case').set(columns).where('id', '=', target.id).execute();
    await linkReceipts(trx, scope.orgId, target.id, receipts, waiting);
    const next = await casTransition(trx, target.id, 'awaiting_invoice', target.version, 'document_paired');
    await matchCase.send(trx, newMatchRun(scope.orgId, target.id, next.version));
    return;
  }
  const caseId = await createCase(trx, scope, 'invoice_paired', { ...columns, receipt_id: receipts[0]!.id, location_id: receipts[0]!.location_id });
  await linkReceipts(trx, scope.orgId, caseId, receipts, waiting);
  await matchCase.send(trx, newMatchRun(scope.orgId, caseId, 1));
}

// A confirmed receipt: pair it with the invoices waiting for it (the Pairer
// says which to try). Pairing one again may pair it, keep it waiting for
// further receipts or hand it to a person. A receipt no invoice took opens its
// own case (awaiting_invoice).
async function pairReceipt(trx: Tx, p: Extract<PairPayload, { side: 'receipt' }>): Promise<void> {
  const receipt = await trx.selectFrom('receipt').select(['id', 'company_id', 'supplier_id', 'location_id', 'status']).where('id', '=', p.receiptId).executeTakeFirstOrThrow();
  if (receipt.status !== 'confirmed') throw new Error(`case.pair: receipt ${receipt.id} is not confirmed`);
  await lockPairing(trx, receipt.company_id);
  if (await receiptOnACase(trx, receipt.id)) return; // already paired

  const pairer = currentPairer();
  for (const caseId of await pairer.casesForReceipt(trx, { companyId: receipt.company_id, receiptId: receipt.id, supplierId: receipt.supplier_id })) {
    const c = await lockCase(trx, caseId);
    if (!c || c.state !== 'awaiting_receipt' || !c.invoice_document_id || !c.invoice_extraction_id) continue;
    const invoice = await invoiceReading(trx, c.invoice_extraction_id);
    const pairing = await pairer.receiptsForInvoice(trx, { companyId: c.company_id, documentId: c.invoice_document_id, caseId: c.id, supplierId: c.supplier_id, invoice });
    if (pairing.kind === 'paired') await pairCaseWith(trx, p.orgId, c, pairing.receiptIds, 'document_paired');
    else if (pairing.kind === 'ambiguous') await needsPairing(trx, c.id, c.version, pairing.reason);
  }
  if (await receiptOnACase(trx, receipt.id)) return;
  await createCase(trx, { orgId: p.orgId, companyId: receipt.company_id }, 'receipt_confirmed', {
    supplier_id: receipt.supplier_id,
    receipt_id: receipt.id,
    location_id: receipt.location_id,
  });
}

// ── pairing helpers (E10-T2) ───────────────────────────────────────────────

type CaseColumns = Parameters<typeof createCase>[3];

const receiptOnACase = async (trx: Tx, receiptId: string) =>
  !!(await trx.selectFrom('ap_case').select('id').where('receipt_id', '=', receiptId).executeTakeFirst()) ||
  !!(await trx.selectFrom('ap_case_receipt').select('id').where('receipt_id', '=', receiptId).executeTakeFirst());

// The receipts in the given order; each must be a confirmed receipt of the company.
async function confirmedReceipts(trx: Tx, companyId: string, receiptIds: string[]) {
  if (!receiptIds.length) throw new Error('case.pair: no receipts to pair');
  const rows = await trx.selectFrom('receipt').select(['id', 'company_id', 'status', 'location_id']).where('id', 'in', receiptIds).execute();
  return receiptIds.map((id) => {
    const r = rows.find((x) => x.id === id);
    if (!r || r.company_id !== companyId) throw new Error(`case.pair: receipt ${id} is not a receipt of this company`);
    if (r.status !== 'confirmed') throw new Error(`case.pair: receipt ${id} is not confirmed`);
    return r;
  });
}

// The cases that hold one of these receipts and wait for its invoice.
const receiptOnlyCases = (trx: Tx, receiptIds: string[]) =>
  trx
    .selectFrom('ap_case')
    .select(['id', 'version', 'receipt_id'])
    .where('receipt_id', 'in', receiptIds)
    .where('state', '=', 'awaiting_invoice')
    .where('invoice_document_id', 'is', null)
    .orderBy('created_at')
    .orderBy('id')
    .forUpdate()
    .execute();

// Gives an invoice case its receipts: the first as ap_case.receipt_id, the
// others in ap_case_receipt. A receipt's own waiting case (awaiting_invoice)
// is closed as merged into this one. The receipts themselves are not
// touched: they stay our receiving record.
async function linkReceipts(trx: Tx, orgId: string, caseId: string, receipts: { id: string; location_id: string }[], waiting: { id: string; version: number }[]): Promise<void> {
  const [first, ...more] = receipts;
  await trx.updateTable('ap_case').set({ receipt_id: first!.id, location_id: first!.location_id, state_reason: null }).where('id', '=', caseId).execute();
  for (const w of waiting) {
    if (w.id === caseId) continue;
    await casTransition(trx, w.id, 'awaiting_invoice', w.version, 'case_closed');
    await trx.updateTable('ap_case').set({ state_reason: `merged into case ${caseId}` }).where('id', '=', w.id).execute();
    await recordEvent(trx, 'case.merged', { entity: 'ap_case', id: w.id }, { into: caseId });
  }
  await addCaseReceipts(
    trx,
    orgId,
    caseId,
    more.map((r) => r.id)
  );
}

// An invoice case that already exists (awaiting_receipt, awaiting_pairing
// when a person confirms, or needs_manual_reading when a person entered its
// invoice: rereadCase) gets its receipts and goes to matching. Returns the
// match job's id.
async function pairCaseWith(
  trx: Tx,
  orgId: string,
  c: { id: string; company_id: string; state: CaseState; version: number },
  receiptIds: string[],
  event: 'document_paired' | 'pair_confirmed' | 'fields_entered'
): Promise<string> {
  const receipts = await confirmedReceipts(trx, c.company_id, receiptIds);
  await linkReceipts(trx, orgId, c.id, receipts, await receiptOnlyCases(trx, receiptIds));
  const next = await casTransition(trx, c.id, c.state, c.version, event);
  return matchCase.send(trx, newMatchRun(orgId, c.id, next.version));
}

// An invoice case waiting for its receipt that a person must pair
// (pairing_ambiguous); the reason is shown on the case.
async function needsPairing(trx: Tx, caseId: string, version: number, reason: string): Promise<void> {
  await casTransition(trx, caseId, 'awaiting_receipt', version, 'pairing_ambiguous');
  await trx.updateTable('ap_case').set({ state_reason: reason }).where('id', '=', caseId).execute();
  await recordEvent(trx, 'case.pairing_needed', { entity: 'ap_case', id: caseId }, { reason });
}

// A bookkeeper confirms which confirmed receipts belong to a case awaiting
// pairing (pair_confirmed → matching): from the candidates the case view
// shows (repositories/pairing.ts pairingCandidates) or any other confirmed
// receipt of the company. The match then checks supplier, reference and
// lines as for any pair, so a wrong pair is held, never paid. A receipt that
// another invoice case already uses can't be paired again (many invoices for
// one receipt stay manual in the MVP). Audited with the user. Runs in the
// caller's transaction (events.ts pairConfirmed); returns the match job's id.
export async function confirmPair(trx: Tx, a: { orgId: string; caseId: string; receiptIds: string[]; userId: string; reason?: string }): Promise<string> {
  if (!a.receiptIds.length) throw new Error(`case ${a.caseId}: choose at least one receipt`);
  if (new Set(a.receiptIds).size !== a.receiptIds.length) throw new Error(`case ${a.caseId}: a receipt is listed twice`);
  const scope = await trx.selectFrom('ap_case').select('company_id').where('id', '=', a.caseId).executeTakeFirst();
  if (!scope) throw new Error(`case ${a.caseId} not found`);
  await lockPairing(trx, scope.company_id);
  const c = await lockCase(trx, a.caseId);
  if (!c || c.state !== 'awaiting_pairing') throw new Error(`case ${a.caseId}: only a case awaiting pairing can be paired by hand (it is ${c?.state ?? 'not found'})`);
  const used = await receiptUse(trx, a.receiptIds);
  for (const id of a.receiptIds) {
    const by = used.get(id);
    if (by) throw new Error(`case ${c.id}: receipt ${id} is already paired with case ${by}`);
  }
  const jobId = await pairCaseWith(trx, a.orgId, c, a.receiptIds, 'pair_confirmed');
  await audit(trx, {
    actor: { userId: a.userId },
    action: 'case.pair_confirmed',
    entity: 'ap_case',
    id: c.id,
    before: { state: c.state, reason: c.state_reason },
    after: { state: 'matching', receiptIds: a.receiptIds, reason: a.reason ?? null },
  });
  return jobId;
}

// States in which a person's reading replaces the case's invoice reading:
// before matching, and those a changed input re-matches from. A case in SEF,
// in a payment batch, paid or closed keeps its reading.
const REREADABLE: CaseState[] = ['needs_manual_reading', 'awaiting_receipt', 'awaiting_pairing', ...REMATCHABLE];

type CaseRow = NonNullable<Awaited<ReturnType<typeof lockCase>>>;

// A new reading of an invoice document a case already has (E10-T6). Only a
// person's reading (method 'manual', enterReading in manualReading.ts)
// replaces it: an agent reads a document once, so a repeated agent reading or
// pair job changes nothing. The case gets the entered invoice and goes on:
//   needs_manual_reading,  paired by the Pairer like a new invoice
//   awaiting_receipt       (fields_entered / document_paired → matching),
//                          else awaiting_receipt, or awaiting_pairing when
//                          the pair is unclear
//   awaiting_pairing       waits for the person who pairs it (E10-T2)
//   matching and decided   matched again (case.match: input_changed)
// Entered readings go through the same checks: invoice_sources verifies them
// against the text layer like an agent's.
async function rereadCase(trx: Tx, p: Extract<PairPayload, { side: 'invoice' }>, c: CaseRow): Promise<void> {
  if (p.extractionId === null || p.extractionId === c.invoice_extraction_id) return;
  const e = await trx.selectFrom('extraction').select('method').where('id', '=', p.extractionId).executeTakeFirstOrThrow();
  if (e.method !== 'manual') return;
  const subject = { entity: 'ap_case', id: c.id };
  if (!REREADABLE.includes(c.state)) {
    await recordEvent(trx, 'reading.not_applied', subject, { extractionId: p.extractionId, reason: `case is ${c.state}` });
    return;
  }
  const invoice = await invoiceReading(trx, p.extractionId);
  const read = await invoiceColumns(trx, c.company_id, p.documentId, p.extractionId, invoice);
  // A corrected invoice keeps its supplier and the original's agreed lines (linkCorrection).
  const columns = {
    ...read,
    supplier_id: c.corrects_invoice_no ? c.supplier_id : read.supplier_id,
    register_no: c.corrects_invoice_no ? c.register_no : read.invoice_no,
  };
  await recordEvent(trx, 'case.reading_entered', subject, { extractionId: p.extractionId, previous: c.invoice_extraction_id });

  if (c.state === 'awaiting_pairing') {
    await trx.updateTable('ap_case').set(columns).where('id', '=', c.id).execute();
    return;
  }
  if (REMATCHABLE.includes(c.state)) {
    await trx.updateTable('ap_case').set(columns).where('id', '=', c.id).execute();
    await matchCase.send(trx, newMatchRun(p.orgId, c.id, c.version));
    return;
  }

  // needs_manual_reading or awaiting_receipt: the case has no receipt yet.
  // Paired as a new invoice would be (E10-T2): a receipt waiting in its own
  // case (awaiting_invoice) moves to this case and that one closes
  // (linkReceipts); an unclear pair goes to a person (awaiting_pairing).
  await trx.updateTable('ap_case').set(columns).where('id', '=', c.id).execute();
  const pairing = await currentPairer().receiptsForInvoice(trx, { companyId: c.company_id, documentId: p.documentId, caseId: c.id, supplierId: columns.supplier_id, invoice });
  if (pairing.kind === 'paired') {
    await pairCaseWith(trx, p.orgId, c, pairing.receiptIds, c.state === 'needs_manual_reading' ? 'fields_entered' : 'document_paired');
    return;
  }
  let version = c.version;
  if (c.state === 'needs_manual_reading') version = (await casTransition(trx, c.id, c.state, c.version, 'invoice_awaiting_receipt')).version;
  if (pairing.kind === 'ambiguous') await needsPairing(trx, c.id, version, pairing.reason);
}

// A corrected invoice for a held case or one rejected in SEF (decided
// 2026-12-18, as in the prototype): the earlier version goes to
// ap_case_revision, the case gets the new invoice and version + 1, and is
// matched again against the same receipt (the delivery note is never
// replaced) and the original's agreed lines (register_no is kept).
async function linkCorrection(trx: Tx, p: Extract<PairPayload, { side: 'invoice' }>, caseId: string): Promise<void> {
  const subject = { entity: 'ap_case', id: caseId };
  const c = await lockCase(trx, caseId);
  if (!c || (c.state !== 'held' && c.state !== 'rejected_in_sef')) {
    await recordEvent(trx, 'correction.not_linked', subject, { documentId: p.documentId, reason: c ? `case is ${c.state}` : 'case not found' });
    return;
  }
  if (p.extractionId === null) {
    // A failed reading never aborts: the case stays held / rejected_in_sef with
    // the earlier version until the bookkeeper enters the corrected invoice's
    // fields (enterReading with correctsCaseId, E10-T6), which links it here.
    await recordEvent(trx, 'correction.unread', subject, { documentId: p.documentId });
    return;
  }
  const invoice = await invoiceReading(trx, p.extractionId);
  const last = await lastDecision(trx, c.id, c.version);
  const failed = last?.match_run_id
    ? await trx
        .selectFrom('check_result')
        .select(['name', 'impact'])
        .where('match_run_id', '=', last.match_run_id)
        .where('ok', '=', false)
        .where('blocking', '=', true)
        .orderBy('ordinal')
        .orderBy('created_at')
        .orderBy('id')
        .execute()
    : [];
  await trx
    .insertInto('ap_case_revision')
    .values({
      org_id: p.orgId,
      case_id: c.id,
      version: c.version,
      invoice_document_id: c.invoice_document_id,
      invoice_extraction_id: c.invoice_extraction_id,
      invoice_no: c.invoice_no,
      decision: last?.decision ?? 'held',
      problems: failed.map((f) => f.name),
      at_stake: sumMinor(failed.map((f) => f.impact)),
    })
    .execute();
  const next = await casTransition(trx, c.id, c.state, c.version, 'correction_linked');
  const { supplier_id: _sameSupplier, ...columns } = await invoiceColumns(trx, c.company_id, p.documentId, p.extractionId, invoice);
  await trx
    .updateTable('ap_case')
    .set({ ...columns, corrects_invoice_no: c.corrects_invoice_no ?? c.invoice_no })
    .where('id', '=', c.id)
    .execute();
  await matchCase.send(trx, newMatchRun(p.orgId, c.id, next.version));
}

// ── case.match ─────────────────────────────────────────────────────────────

// The inputs of a case by its match type, and the match that runs on them:
// three-way against the receipt and agreed prices, two-way against the
// supplier's recurring expense (no receipt, so no note for decide()).
// TODO(E10-T3 follow-up): no_match_manual cases (a bookkeeper's decision with
// a reason) need agreed rules for their checks and approval (E10-T4); until
// then they load as three-way and fail without a receipt.
async function caseInputs(trx: Tx, c: { id: string; match_type: CaseMatchType }) {
  if (c.match_type === 'two_way_recurring') {
    const input = await loadTwoWayInputs(trx, c.id);
    return input && { input, note: undefined, matchType: 'two_way_recurring' as const, run: () => matchTwoWay(input) };
  }
  const input = await loadMatchInputs(trx, c.id);
  return input && { input, note: input.receipt.doc, matchType: 'three_way' as const, run: () => matchInvoice(input) };
}

// Runs matchInvoice on the case's inputs and stores one check_result row per
// check, numbered by its position in the run (ordinal): an invoice that
// repeats a line code gives two checks with the same name. Started by pairing
// (the case is matching) or by a changed input (the case is decided:
// input_changed moves it back to matching first). The input
// hash makes a duplicate event do nothing: same inputs, policy version and
// code as the last decision, no new run.
export const matchCase = defineJob<MatchPayload>({
  name: 'case.match',
  parse: parseMatch,
  key: (p) => `${p.caseId}:${p.version}:${p.runId}`,
  retry: RETRY,
  expireInSeconds: 60,
  deadLetter: 'case.match.dead',
  handler: async (trx, p) => {
    const c = await lockCase(trx, p.caseId);
    if (!c || c.version !== p.version) return; // gone, or a newer invoice version has its own run
    if (!REMATCHABLE.includes(c.state)) return; // paid, closed, in SEF, waiting … (see REMATCHABLE)
    const loaded = await caseInputs(trx, c);
    if (!loaded) return;
    const { input } = loaded;
    const { policyVersion } = input;
    const inputHash = sha256(toJsonb(input));

    if (c.state !== 'matching') {
      const last = await lastDecision(trx, c.id, c.version);
      if (last && last.input_hash === inputHash && last.policy_version === policyVersion && last.code_version === CODE_VERSION) return;
      await casTransition(trx, c.id, c.state, c.version, 'input_changed');
    }

    const checks = loaded.run();
    // A new account on the invoice waits for a person (E07-T2); the case stays held on bank_account.
    if (c.supplier_id && checks.some((x) => x.name === 'bank_account' && !x.ok)) await accountSeenOnInvoice(trx, c.supplier_id, input);
    await trx
      .insertInto('check_result')
      .values(
        checks.map((x, ordinal) => ({
          org_id: p.orgId,
          case_id: c.id,
          case_version: c.version,
          match_run_id: p.runId,
          ordinal,
          name: x.name,
          ok: x.ok,
          blocking: x.blocking,
          detail: x.detail,
          impact: x.impactRsd,
          sources: toJsonb(x.sources),
          policy_version: policyVersion,
          // Not now(): runs of one case are serialised by the row lock, so
          // clock time orders them (case.decide acts on the latest run only).
          created_at: sql<Date>`clock_timestamp()`,
        }))
      )
      .execute();
    await recordEvent(trx, 'case.matched', { entity: 'ap_case', id: c.id }, { runId: p.runId, version: c.version, failed: blockingFailures({ checks }).map((x) => x.name) });
    await decideCase.send(trx, { orgId: p.orgId, caseId: c.id, version: c.version, runId: p.runId, inputHash, approvalId: null });
  },
});

// ── case.decide ────────────────────────────────────────────────────────────

const DECIDE_EVENT: Record<Exclude<Decision, 'approved'>, CaseEvent> = {
  held: 'decide_held',
  needs_approval: 'decide_needs_approval',
  ready: 'decide_ready',
};

function reasons(decision: Decision, checks: Check[], policy: Policy, amount: Minor, approvalId: string | null): string[] {
  if (decision === 'held') return blockingFailures({ checks }).map((x) => `${x.name}: ${x.detail}`);
  if (decision === 'needs_approval') return [amount > policy.approvalLimitRsd ? 'amount above the approval limit' : 'the policy requires approval of every invoice'];
  if (decision === 'approved') return [`approval ${approvalId ?? ''}`.trim()];
  return [];
}

// The approvals that count for a case version and amount: only the policy's
// approvers, when it names any. Also used by the payment batch re-check.
export const countingApprovals = (trx: Tx, caseId: string, version: number, amount: Minor, policy: Policy) =>
  trx
    .selectFrom('approval')
    .select(['id', 'user_id'])
    .where('case_id', '=', caseId)
    .where('case_version', '=', version)
    .where('decision', '=', 'approved')
    .where('amount', '=', amount)
    .$if(policy.approvers.length > 0, (q) => q.where('user_id', 'in', policy.approvers))
    .orderBy('decided_at')
    .orderBy('id')
    .execute();

// decide() on one match run, with the approvals recorded for this case
// version and amount. From matching it always decides; from needs_approval
// (approval.recorded) it can only grant the approval. A held case is never
// released by an approval: decide() returns held whatever the approvals.
export const decideCase = defineJob({
  name: 'case.decide',
  parse: parseDecide,
  key: (p) => `${p.caseId}:${p.version}:${p.runId}:${p.approvalId ?? 'match'}`,
  retry: RETRY,
  expireInSeconds: 60,
  deadLetter: 'case.decide.dead',
  handler: async (trx, p) => {
    const c = await lockCase(trx, p.caseId);
    if (!c || c.version !== p.version) return;
    const fromMatching = c.state === 'matching';
    if (!fromMatching && !(c.state === 'needs_approval' && p.approvalId)) return; // already decided
    const latest = await trx
      .selectFrom('check_result')
      .select('match_run_id')
      .where('case_id', '=', c.id)
      .where('case_version', '=', c.version)
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(1)
      .executeTakeFirst();
    if (latest?.match_run_id !== p.runId) return; // a newer run decides
    const loaded = await caseInputs(trx, c);
    if (!loaded) return;
    const { input } = loaded;

    const rows = await trx.selectFrom('check_result').selectAll().where('match_run_id', '=', p.runId).where('case_id', '=', c.id).orderBy('ordinal').orderBy('created_at').orderBy('id').execute();
    // Decisions use the company's current policy version (E10-T4). Checks
    // made under an earlier version (the policy changed after this run) are
    // matched again first, so the checks and the decision share one version.
    if (rows.some((r) => r.policy_version !== input.policyVersion)) {
      await matchCase.send(trx, newMatchRun(p.orgId, c.id, c.version));
      return;
    }
    const checks: Check[] = rows.map((r) => ({ name: r.name, ok: r.ok, blocking: r.blocking, detail: r.detail, impactRsd: r.impact, sources: sourceRefs(r.sources, `check_result ${r.id}`) }));
    const { policy, policyVersion } = input;
    const amount = input.invoice.doc.totalAmount.value;
    const approvals = await countingApprovals(trx, c.id, c.version, amount, policy);
    // Agent errors never reach matching (they go to needs_manual_reading), so errors is empty.
    const decision = decide({ id: c.id, invoice: input.invoice.doc, ...(loaded.note ? { note: loaded.note } : {}), errors: [], checks, matchType: loaded.matchType }, policy, approvals.length ? [c.id] : []);
    if (!fromMatching && decision !== 'approved') return; // this approval doesn't cover the version, amount or approvers

    if (fromMatching) await casTransition(trx, c.id, 'matching', c.version, DECIDE_EVENT[decision === 'approved' ? 'needs_approval' : decision]);
    if (decision === 'approved') await casTransition(trx, c.id, 'needs_approval', c.version, 'approval_granted');
    const approval = decision === 'approved' ? approvals[0] : undefined;
    await trx
      .insertInto('decision_log')
      .values({
        org_id: p.orgId,
        case_id: c.id,
        case_version: c.version,
        match_run_id: p.runId,
        decision,
        reasons: reasons(decision, checks, policy, amount, approval?.id ?? null),
        policy: toJsonb(policy),
        policy_version: policyVersion,
        amount,
        input_hash: p.inputHash,
        code_version: CODE_VERSION,
        decided_by: approval?.user_id ?? null, // the approver when an approval released it; null: code decided
        decided_at: sql<Date>`clock_timestamp()`,
      })
      .execute();
    const state = decision === 'approved' ? 'approved' : decision;
    await audit(trx, { actor: { system: 'case.decide' }, action: 'case.decide', entity: 'ap_case', id: c.id, before: { state: c.state }, after: { state, decision, runId: p.runId } });
    await recordEvent(trx, 'case.decided', { entity: 'ap_case', id: c.id }, { decision, runId: p.runId, version: c.version });

    // A hold gets the owner's explanation and, only when our own reading
    // verified and the supplier is known (like completePair), a claim draft:
    // each once per case version (claims.ts). Neither is sent by code.
    if (decision === 'held') {
      const held = { orgId: p.orgId, caseId: c.id, version: c.version, runId: p.runId };
      if (!(await writtenFor(trx, explainHold.name, c.id, c.version))) await explainHoldJob.send(trx, held);
      if (ownReadingVerified(checks) && input.supplier && !(await writtenFor(trx, draftClaim.name, c.id, c.version))) await draftClaimJob.send(trx, held);
    }
    // needs_approval: the approvers are notified (E12-T3), once per case
    // version (the job's key), so a re-decision at the same version sends nothing.
    if (decision === 'needs_approval') await approvalRequestedJob.send(trx, { orgId: p.orgId, caseId: c.id, version: c.version });
  },
});

// An approver rejected the approval of a needs_approval case (approval.recorded
// with decision 'rejected'): the case goes to held, with the approver as the
// decider. This is the one move into held that is not decide()'s: an explicit
// human rejection (E10, decided 2026-12-18). Like case.decide it is a
// compare-and-set transition with a decision_log row and an audit entry; the
// policy, inputs and match run are those of the decision it overrules.
export async function holdRejectedApproval(trx: Tx, a: { id: string; case_id: string; case_version: number; user_id: string; reason: string | null }): Promise<boolean> {
  const c = await lockCase(trx, a.case_id);
  if (!c || c.state !== 'needs_approval' || c.version !== a.case_version) return false;
  const last = await lastDecision(trx, c.id, c.version);
  if (!last) throw new Error(`case ${c.id} is needs_approval at version ${c.version} with no decision`);
  await casTransition(trx, c.id, 'needs_approval', c.version, 'approval_rejected');
  await trx
    .insertInto('decision_log')
    .values({
      org_id: c.org_id,
      case_id: c.id,
      case_version: c.version,
      match_run_id: last.match_run_id,
      decision: 'held',
      reasons: [`approval ${a.id} rejected${a.reason ? `: ${a.reason}` : ''}`],
      policy: toJsonb(last.policy),
      policy_version: last.policy_version,
      amount: last.amount,
      input_hash: last.input_hash,
      code_version: CODE_VERSION,
      decided_by: a.user_id,
      decided_at: sql<Date>`clock_timestamp()`,
    })
    .execute();
  await audit(trx, { actor: { userId: a.user_id }, action: 'case.approval_rejected', entity: 'ap_case', id: c.id, before: { state: c.state }, after: { state: 'held', decision: 'held', approvalId: a.id } });
  await recordEvent(trx, 'case.decided', { entity: 'ap_case', id: c.id }, { decision: 'held', approvalId: a.id, version: c.version });
  return true;
}
