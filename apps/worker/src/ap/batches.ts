// Payment batches (E13-T1): a person groups payable cases of one company into
// a batch, exports it and marks it paid. The rules are pure
// (packages/domain/src/paymentBatch.ts); this module runs them in the
// caller's transaction (withTenant), with compare-and-set moves of the case
// (casTransition) and the batch, an audit_log row for every step and the user
// who took it. Every function here is a human action: nothing creates,
// exports, pays or cancels a batch on its own, and nothing is ever sent to a
// bank.
//
//   createBatch / addToBatch  a ready, approved or accepted_in_sef case of the
//                             batch's company, which still passes now
//                             (payableProblems: decide() re-run on the current
//                             inputs, the supplier's confirmed account): one
//                             payment order, the case → in_payment_batch.
//                             A held, needs_approval or pending-account case is
//                             refused (BatchError 409);
//   removeFromBatch           draft only: the order is marked removed, the case
//                             goes back to the state it was added from;
//   exportBatch               draft → exported, after the same re-check of
//                             every order: a case that no longer passes (a new
//                             failed check, a pending account, a policy that
//                             now asks for approval) is dropped with its
//                             reasons, which the result and the audit row show;
//   markOrderPaid / markBatchPaid  exported only, by hand with a date: the
//                             case → paid; the batch is paid when its last
//                             order is;
//   cancelBatch               draft or exported with no paid order: every case
//                             goes back.
//
// A case that goes back is matched again (case.match): while batched it isn't
// re-matched on a changed input, so its decision is brought up to date; one
// whose inputs didn't change keeps its decision. One case is in at most one
// batch: the case row lock and the state compare-and-set, and a partial unique
// index (20261218_e13t1_payment_batches) under them.
//
// Not built here (seams): the bank import file (E13-T3, OQ-17: bank_format and
// export_document_id stay null; exportBatch returns the orders for an
// exporter), IPS QR (E13-T4, OQ-19), payment model / poziv na broj / šifra
// plaćanja rules beyond today's (E13-T2, OQ-09 / OQ-20 / OQ-21: model empty,
// reference = invoice number, code 221), the human-readable draft of a batch
// (E13-T6: buildPaymentCsv over exportBatch's orders), partial payments and
// several invoices in one transfer (out of MVP scope), and the API routes
// that map BatchError.status to HTTP (E11).

import { sql } from 'kysely';

import { blockingFailures, decide, matchInvoice, type Decision } from '../../../../packages/domain/src/ap.js';
import { belgradeLocal } from '../../../../packages/domain/src/dates.js';
import type { Minor } from '../../../../packages/domain/src/money.js';
import {
  batchTotal,
  batchTransition,
  isEditable,
  isPayable,
  orderDrift,
  PAYABLE_STATES,
  payableProblems,
  RETURN_EVENT,
  type BatchStatus,
  type PayableFacts,
  type PayableState,
} from '../../../../packages/domain/src/paymentBatch.js';
import { PAYMENT_CODE, type PaymentOrder } from '../../../../packages/domain/src/payments.js';
import { formatRef, type SourceRef } from '../../../../packages/domain/src/sources.js';
import { normalizeAccount } from '../../../../packages/domain/src/validation.js';
import { audit, recordEvent } from '../../../../packages/db/src/audit.js';
import { sourceRefs, toJsonb } from '../../../../packages/db/src/codec.js';
import { loadMatchInputs, type LoadedMatchInput } from '../../../../packages/db/src/repositories/matchInputs.js';
import type { Tx } from '../../../../packages/db/src/tx.js';
import { casTransition } from '../casTransition.js';
import { countingApprovals, lockCase, matchCase, newMatchRun, REMATCHABLE } from './cases.js';

// status: what the API answers (404 not found or not visible, 409 refused in
// this state, 422 bad input); reasons: what the bookkeeper is shown.
export class BatchError extends Error {
  constructor(
    message: string,
    readonly status: 404 | 409 | 422,
    readonly reasons: string[] = []
  ) {
    super(reasons.length ? `${message}: ${reasons.join('; ')}` : message);
    this.name = 'BatchError';
  }
}

interface Human {
  userId: string;
}

export interface DroppedOrder {
  caseId: string;
  orderId: string;
  reasons: string[];
}

export interface ExportResult {
  batchId: string;
  status: BatchStatus; // exported, or still draft when every order was dropped
  orders: PaymentOrder[]; // for the bank file (E13-T3), IPS QR (E13-T4) or the review CSV (E13-T6)
  total: Minor;
  dropped: DroppedOrder[];
}

const today = () => belgradeLocal(new Date()).date;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

type CaseRow = NonNullable<Awaited<ReturnType<typeof lockCase>>>;

const lockBatch = async (trx: Tx, batchId: string) => {
  const b = await trx.selectFrom('payment_batch').selectAll().where('id', '=', batchId).forUpdate().executeTakeFirst();
  if (!b) throw new BatchError(`payment batch ${batchId} not found`, 404);
  return b;
};
type BatchRow = Awaited<ReturnType<typeof lockBatch>>;

const activeOrders = (trx: Tx, batchId: string) =>
  trx.selectFrom('payment_order').selectAll().where('batch_id', '=', batchId).where('removed_at', 'is', null).orderBy('created_at').orderBy('id').execute();
type OrderRow = Awaited<ReturnType<typeof activeOrders>>[number];

// The batch moves only from the status it was read in: the update has
// `where status = <read status>` and this checks it hit the row.
function moved(row: { id: string } | undefined, b: BatchRow): void {
  if (!row) throw new BatchError(`payment batch ${b.id} is no longer ${b.status}`, 409);
}

// The company's own account the batch pays from: confirmed and in force today.
async function payerAccount(trx: Tx, companyId: string, accountId: string, day: string) {
  const a = await trx.selectFrom('company_bank_account').selectAll().where('id', '=', accountId).executeTakeFirst();
  const problems: string[] = [];
  if (!a || a.company_id !== companyId) problems.push(`account ${accountId} is not an account of company ${companyId}`);
  else {
    if (a.status !== 'confirmed') problems.push(`payer account ${a.account_number} is ${a.status}`);
    if (a.valid_from > day || (a.valid_to !== null && a.valid_to < day)) problems.push(`payer account ${a.account_number} is not in force on ${day}`);
  }
  return { account: a, problems };
}

// The supplier's account with the invoice's number, in force today: the
// confirmed one if there is one. Never the invoice reading itself.
async function payeeAccount(trx: Tx, supplierId: string, invoiceAccount: string, day: string) {
  const wanted = normalizeAccount(invoiceAccount);
  if (!wanted) return null;
  const rows = await trx
    .selectFrom('supplier_bank_account')
    .select(['id', 'version', 'account_number', 'status'])
    .where('supplier_id', '=', supplierId)
    .where('valid_from', '<=', day)
    .where((eb) => eb.or([eb('valid_to', 'is', null), eb('valid_to', '>=', day)]))
    .orderBy('valid_from', 'desc')
    .orderBy('id')
    .execute();
  const same = rows.filter((r) => normalizeAccount(r.account_number) === wanted);
  return same.find((r) => r.status === 'confirmed') ?? same[0] ?? null;
}

interface Current {
  facts: PayableFacts;
  input: LoadedMatchInput;
  account: Awaited<ReturnType<typeof payeeAccount>>;
}

// The case as decide() sees it now: the match and decision run again on the
// current inputs, policy and approvals (nothing is stored; the stored decision
// is case.decide's). `state` is the state it is paid from.
async function current(trx: Tx, c: CaseRow, state: PayableState, day: string): Promise<Current> {
  const input = await loadMatchInputs(trx, c.id);
  if (!input) throw new BatchError(`case ${c.id} not found`, 404);
  const checks = matchInvoice(input);
  const amount = input.invoice.doc.totalAmount.value;
  const approvals = await countingApprovals(trx, c.id, c.version, amount, input.policy);
  const decision = decide({ id: c.id, invoice: input.invoice.doc, note: input.receipt.doc, errors: [], checks }, input.policy, approvals.length ? [c.id] : []);
  const invoiceAccount = input.invoice.doc.supplierAccount.value;
  const account = c.supplier_id ? await payeeAccount(trx, c.supplier_id, invoiceAccount, day) : null;
  const dueDate = c.due_date ?? (DAY.test(input.invoice.doc.dueDate.value) ? input.invoice.doc.dueDate.value : null);
  return {
    input,
    account,
    facts: {
      state,
      decision,
      failed: blockingFailures({ checks }).map((x) => x.name),
      amount,
      valueDate: dueDate,
      invoiceAccount,
      account: account ? { number: account.account_number, status: account.status } : null,
    },
  };
}

// ── Listing ────────────────────────────────────────────────────────────────

// The cases a bookkeeper can pick for a new batch: payable and not in a batch
// (a batched case is in_payment_batch), optionally by due date range.
export const payableCases = (trx: Tx, companyId: string, due: { from?: string; to?: string } = {}) =>
  trx
    .selectFrom('ap_case')
    .select(['id', 'case_ref', 'invoice_no', 'supplier_id', 'amount', 'due_date', 'state'])
    .where('company_id', '=', companyId)
    .where('state', 'in', [...PAYABLE_STATES])
    .$if(due.from !== undefined, (q) => q.where('due_date', '>=', due.from!))
    .$if(due.to !== undefined, (q) => q.where('due_date', '<=', due.to!))
    .orderBy('due_date')
    .orderBy('id')
    .execute();

// A batch, its orders still in it and their total (integer para).
export async function batchSummary(trx: Tx, batchId: string) {
  const batch = await trx.selectFrom('payment_batch').selectAll().where('id', '=', batchId).executeTakeFirst();
  if (!batch) throw new BatchError(`payment batch ${batchId} not found`, 404);
  const orders = await activeOrders(trx, batchId);
  return { batch, orders, total: batchTotal(orders) };
}

// ── Create, add, remove ────────────────────────────────────────────────────

// A new draft batch for a company, paid from one of its confirmed accounts,
// with the cases the bookkeeper picked. All or nothing: one refused case
// refuses the batch.
export async function createBatch(
  trx: Tx,
  { companyId, payerAccountId, caseIds, userId }: Human & { companyId: string; payerAccountId: string; caseIds: readonly string[] }
): Promise<{ batchId: string; orderIds: string[] }> {
  const company = await trx.selectFrom('company').select(['id', 'org_id']).where('id', '=', companyId).executeTakeFirst();
  if (!company) throw new BatchError(`company ${companyId} not found`, 404);
  const day = today();
  const payer = await payerAccount(trx, companyId, payerAccountId, day);
  if (payer.problems.length) throw new BatchError(`payment batch for company ${companyId} refused`, 409, payer.problems);
  const { id } = await trx
    .insertInto('payment_batch')
    .values({ org_id: company.org_id, company_id: companyId, payer_account_id: payerAccountId, created_by: userId })
    .returning('id')
    .executeTakeFirstOrThrow();
  await audit(trx, { actor: { userId }, action: 'payment_batch.create', entity: 'payment_batch', id, before: null, after: { companyId, payerAccountId, status: 'draft' } });
  await recordEvent(trx, 'payment_batch.created', { entity: 'payment_batch', id }, { companyId });
  const batch = await lockBatch(trx, id);
  const orderIds: string[] = [];
  for (const caseId of caseIds) orderIds.push(await addCase(trx, batch, caseId, userId, day));
  return { batchId: id, orderIds };
}

export async function addToBatch(trx: Tx, { batchId, caseId, userId }: Human & { batchId: string; caseId: string }): Promise<string> {
  const b = await lockBatch(trx, batchId);
  if (!isEditable(b.status)) throw new BatchError(`payment batch ${b.id} is ${b.status}; cases are added only to a draft`, 409);
  return addCase(trx, b, caseId, userId, today());
}

async function addCase(trx: Tx, b: BatchRow, caseId: string, userId: string, day: string): Promise<string> {
  const c = await lockCase(trx, caseId);
  if (!c) throw new BatchError(`case ${caseId} not found`, 404);
  const refused = (reasons: string[]) => new BatchError(`case ${c.id} can't be added to payment batch ${b.id}`, 409, reasons);
  if (c.company_id !== b.company_id) throw refused(['the case belongs to another company']);
  // Before reading anything else: a held or needs_approval case is never added.
  if (!isPayable(c.state)) throw refused([`case is ${c.state}; only ${PAYABLE_STATES.join(', ')} cases can be paid`]);
  const now = await current(trx, c, c.state, day);
  const problems = payableProblems(now.facts);
  if (problems.length || !now.account || now.facts.amount === null || !now.facts.valueDate) throw refused(problems);

  const supplier = await trx.selectFrom('supplier').select('name').where('id', '=', c.supplier_id!).executeTakeFirstOrThrow();
  const decision = await trx
    .selectFrom('decision_log')
    .select('id')
    .where('case_id', '=', c.id)
    .where('case_version', '=', c.version)
    .orderBy('decided_at', 'desc')
    .orderBy('id', 'desc')
    .limit(1)
    .executeTakeFirst();
  const invoice = now.input.invoice;
  const invoiceNo = invoice.doc.invoiceNumber.value;
  // Every number has a source: the amount as printed on the invoice, the
  // confirmed account row, and the decision that made the case payable.
  const sources: SourceRef[] = [
    { ...invoice.ref, quote: invoice.doc.totalAmount.quote },
    { locator: { kind: 'row', table: 'supplier_bank_account', id: now.account.id, version: now.account.version } },
    ...(decision ? [{ locator: { kind: 'row' as const, table: 'decision_log', id: decision.id } }] : []),
  ];
  const { id: orderId } = await trx
    .insertInto('payment_order')
    .values({
      org_id: c.org_id,
      batch_id: b.id,
      case_id: c.id,
      supplier_bank_account_id: now.account.id,
      recipient_name: supplier.name,
      recipient_account: now.account.account_number,
      amount: now.facts.amount,
      // TODO(E13-T2, OQ-09 / OQ-21): the model and poziv na broj from the UBL
      // invoice, model 97 validation. Today's rule (payments.ts): no model,
      // the invoice number as the reference.
      model: null,
      reference: invoiceNo,
      payment_code: PAYMENT_CODE,
      purpose: `Plaćanje po računu ${invoiceNo}`,
      value_date: now.facts.valueDate,
      case_version: c.version,
      case_state: c.state,
      sources: toJsonb(sources),
      added_by: userId,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  await casTransition(trx, c.id, c.state, c.version, 'added_to_batch');
  await audit(trx, {
    actor: { userId },
    action: 'case.add_to_batch',
    entity: 'ap_case',
    id: c.id,
    before: { state: c.state },
    after: { state: 'in_payment_batch', batchId: b.id, orderId, amount: now.facts.amount },
  });
  return orderId;
}

export async function removeFromBatch(trx: Tx, { batchId, caseId, userId, reason }: Human & { batchId: string; caseId: string; reason?: string }): Promise<void> {
  const b = await lockBatch(trx, batchId);
  if (!isEditable(b.status)) throw new BatchError(`payment batch ${b.id} is ${b.status}; cases are removed only from a draft`, 409);
  const order = (await activeOrders(trx, b.id)).find((o) => o.case_id === caseId);
  if (!order) throw new BatchError(`case ${caseId} is not in payment batch ${b.id}`, 404);
  await returnCase(trx, order, userId, reason?.trim() || 'removed by the bookkeeper', 'case.remove_from_batch');
}

// The order leaves the batch (kept, marked removed with the reason) and the
// case goes back to the state it was added from, then is matched again. A case
// no longer in_payment_batch (closed meanwhile) only loses its order.
async function returnCase(trx: Tx, order: OrderRow, userId: string, reason: string, action: string): Promise<void> {
  const c = await lockCase(trx, order.case_id);
  await trx
    .updateTable('payment_order')
    .set({ removed_at: sql<Date>`now()`, removed_by: userId, removed_reason: reason })
    .where('id', '=', order.id)
    .where('removed_at', 'is', null)
    .execute();
  let state = c?.state ?? null;
  if (c && c.state === 'in_payment_batch') {
    const next = await casTransition(trx, c.id, 'in_payment_batch', c.version, RETURN_EVENT[order.case_state]);
    state = next.state;
    if (REMATCHABLE.includes(next.state)) await matchCase.send(trx, newMatchRun(c.org_id, c.id, next.version));
  }
  await audit(trx, {
    actor: { userId },
    action,
    entity: 'ap_case',
    id: order.case_id,
    before: { state: c?.state ?? null, batchId: order.batch_id, orderId: order.id },
    after: { state, batchId: order.batch_id, orderId: order.id, reason },
  });
}

// ── Export ─────────────────────────────────────────────────────────────────

// draft → exported. Every order is checked again first (decide() on the
// current inputs, the confirmed account, the version and amount it was added
// with); a case that fails is dropped with its reasons. When every order is
// dropped the batch stays a draft. The orders that pass are returned for the
// exporter; nothing is sent.
export async function exportBatch(trx: Tx, { batchId, userId }: Human & { batchId: string }): Promise<ExportResult> {
  const b = await lockBatch(trx, batchId);
  const move = batchTransition(b.status, 'export');
  if (!move.ok) throw new BatchError(`payment batch ${b.id}: ${move.error}`, 409);
  const day = today();
  const payer = await payerAccount(trx, b.company_id, b.payer_account_id, day);
  if (payer.problems.length || !payer.account) throw new BatchError(`payment batch ${b.id} can't be exported`, 409, payer.problems);
  const orders = await activeOrders(trx, b.id);
  if (!orders.length) throw new BatchError(`payment batch ${b.id} has no orders`, 409);
  const company = await trx.selectFrom('company').select('name').where('id', '=', b.company_id).executeTakeFirstOrThrow();

  const kept: { order: OrderRow; decision: Decision }[] = [];
  const dropped: DroppedOrder[] = [];
  for (const order of orders) {
    const c = await lockCase(trx, order.case_id);
    let reasons: string[];
    let decision: Decision = 'held';
    if (!c || c.state !== 'in_payment_batch') reasons = [`case is ${c?.state ?? 'not found'}`];
    else {
      const now = await current(trx, c, order.case_state, day);
      decision = now.facts.decision;
      reasons = [
        ...payableProblems(now.facts),
        ...orderDrift(
          { caseVersion: order.case_version, amount: order.amount, recipientAccount: order.recipient_account },
          { caseVersion: c.version, amount: now.facts.amount, account: now.account?.account_number ?? null }
        ),
      ];
    }
    if (reasons.length) {
      await returnCase(trx, order, userId, `dropped at export: ${reasons.join('; ')}`, 'case.drop_from_batch');
      await recordEvent(trx, 'payment_batch.case_dropped', { entity: 'payment_batch', id: b.id }, { caseId: order.case_id, orderId: order.id, reasons });
      dropped.push({ caseId: order.case_id, orderId: order.id, reasons });
    } else kept.push({ order, decision });
  }

  const total = batchTotal(kept.map((k) => k.order));
  const status: BatchStatus = kept.length ? move.status : b.status;
  // TODO(E13-T3): the bank file: bank_format and export_document_id (stored
  // in object storage with its hash) are set here by the exporter.
  if (kept.length) {
    moved(
      await trx
        .updateTable('payment_batch')
        .set({ status, exported_by: userId, exported_at: sql<Date>`now()` })
        .where('id', '=', b.id)
        .where('status', '=', b.status)
        .returning('id')
        .executeTakeFirst(),
      b
    );
  }
  await audit(trx, {
    actor: { userId },
    action: 'payment_batch.export',
    entity: 'payment_batch',
    id: b.id,
    before: { status: b.status },
    after: { status, orders: kept.length, total, dropped },
  });
  await recordEvent(trx, kept.length ? 'payment_batch.exported' : 'payment_batch.export_emptied', { entity: 'payment_batch', id: b.id }, { orders: kept.length, dropped: dropped.length });

  const paymentOrders: PaymentOrder[] = kept.map(({ order: o, decision }) => ({
    status: decision === 'approved' ? 'approved' : 'ready',
    recipient: o.recipient_name,
    recipientAccount: o.recipient_account,
    amount: o.amount,
    reference: o.reference,
    purpose: o.purpose,
    valueDate: o.value_date,
    payer: company.name,
    payerAccount: payer.account!.account_number,
    source: sourceRefs(o.sources, `payment_order ${o.id} sources`).map(formatRef).join('; '),
  }));
  return { batchId: b.id, status, orders: paymentOrders, total, dropped };
}

// ── Mark paid ──────────────────────────────────────────────────────────────

// By hand, with the date the payment was made (bank statement import is
// E16-T5). Each order's case → paid; the batch → paid with its last order.
export async function markOrderPaid(trx: Tx, { orderId, userId, paidOn }: Human & { orderId: string; paidOn: string }): Promise<{ batchStatus: BatchStatus }> {
  const o = await trx.selectFrom('payment_order').select(['id', 'batch_id']).where('id', '=', orderId).executeTakeFirst();
  if (!o) throw new BatchError(`payment order ${orderId} not found`, 404);
  return payOrders(trx, await lockBatch(trx, o.batch_id), [o.id], userId, paidOn);
}

export async function markBatchPaid(trx: Tx, { batchId, userId, paidOn }: Human & { batchId: string; paidOn: string }): Promise<{ batchStatus: BatchStatus }> {
  return payOrders(trx, await lockBatch(trx, batchId), null, userId, paidOn);
}

async function payOrders(trx: Tx, b: BatchRow, only: string[] | null, userId: string, paidOn: string): Promise<{ batchStatus: BatchStatus }> {
  const move = batchTransition(b.status, 'mark_paid');
  if (!move.ok) throw new BatchError(`payment batch ${b.id}: ${move.error}`, 409);
  if (!DAY.test(paidOn) || paidOn > today()) throw new BatchError(`paid on ${paidOn}: not a date up to today`, 422);
  const unpaid = (await activeOrders(trx, b.id)).filter((o) => o.paid_on === null);
  const orders = only ? unpaid.filter((o) => only.includes(o.id)) : unpaid;
  if (only && orders.length !== only.length) throw new BatchError(`payment order ${only.join(', ')} is not an unpaid order of batch ${b.id}`, 409);

  for (const o of orders) {
    const c = await lockCase(trx, o.case_id);
    if (!c || c.state !== 'in_payment_batch') throw new BatchError(`case ${o.case_id} can't be marked paid`, 409, [`case is ${c?.state ?? 'not found'}`]);
    await casTransition(trx, c.id, 'in_payment_batch', c.version, 'batch_paid');
    await trx.updateTable('payment_order').set({ paid_on: paidOn, paid_by: userId }).where('id', '=', o.id).execute();
    await audit(trx, { actor: { userId }, action: 'case.mark_paid', entity: 'ap_case', id: c.id, before: { state: c.state }, after: { state: 'paid', batchId: b.id, orderId: o.id, paidOn } });
  }

  if (orders.length < unpaid.length) return { batchStatus: b.status };
  moved(
    await trx
      .updateTable('payment_batch')
      .set({ status: move.status, paid_by: userId, paid_at: sql<Date>`now()`, paid_on: paidOn })
      .where('id', '=', b.id)
      .where('status', '=', b.status)
      .returning('id')
      .executeTakeFirst(),
    b
  );
  await audit(trx, { actor: { userId }, action: 'payment_batch.mark_paid', entity: 'payment_batch', id: b.id, before: { status: b.status }, after: { status: move.status, paidOn } });
  await recordEvent(trx, 'payment_batch.paid', { entity: 'payment_batch', id: b.id }, { paidOn });
  return { batchStatus: move.status };
}

// ── Cancel ─────────────────────────────────────────────────────────────────

// A draft or exported batch with no paid order: every case goes back to the
// state it was added from.
export async function cancelBatch(trx: Tx, { batchId, userId, reason }: Human & { batchId: string; reason?: string }): Promise<void> {
  const b = await lockBatch(trx, batchId);
  const move = batchTransition(b.status, 'cancel');
  if (!move.ok) throw new BatchError(`payment batch ${b.id}: ${move.error}`, 409);
  const orders = await activeOrders(trx, b.id);
  if (orders.some((o) => o.paid_on !== null)) throw new BatchError(`payment batch ${b.id} can't be cancelled`, 409, ['some of its orders are already marked paid']);
  const why = reason?.trim() || null;
  for (const o of orders) await returnCase(trx, o, userId, why ? `batch cancelled: ${why}` : 'batch cancelled', 'case.remove_from_batch');
  moved(
    await trx
      .updateTable('payment_batch')
      .set({ status: move.status, cancelled_by: userId, cancelled_at: sql<Date>`now()`, cancel_reason: why })
      .where('id', '=', b.id)
      .where('status', '=', b.status)
      .returning('id')
      .executeTakeFirst(),
    b
  );
  await audit(trx, { actor: { userId }, action: 'payment_batch.cancel', entity: 'payment_batch', id: b.id, before: { status: b.status }, after: { status: move.status, reason: why, returned: orders.length } });
  await recordEvent(trx, 'payment_batch.cancelled', { entity: 'payment_batch', id: b.id }, { returned: orders.length });
}
