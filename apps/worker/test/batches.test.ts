// E13-T1 acceptance: payment batches on the seeded demo tenant. The seed's
// cases wait in matching; the worker matches and decides them (the pinned
// map: F-MD-2026-55302 ready, F-ZP-2026-01184 needs_approval, five held), and
// the test plays the bookkeeper and the owner. Needs Postgres (SKIP_WITHOUT_DB).

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { belgradeLocal } from '../../../packages/domain/src/dates.js';
import type { Minor } from '../../../packages/domain/src/money.js';
import { buildPaymentCsv } from '../../../packages/domain/src/payments.js';
import { auditTrail } from '../../../packages/db/src/audit.js';
import { toJsonb } from '../../../packages/db/src/codec.js';
import { withTenant, type Tx } from '../../../packages/db/src/tx.js';
import { seedDemo, type DemoTenant } from '../../../scripts/seed-demo.js';
import { addToBatch, BatchError, batchSummary, cancelBatch, createBatch, exportBatch, markBatchPaid, markOrderPaid, payableCases, removeFromBatch } from '../src/ap/batches.js';
import { matchCase, newMatchRun } from '../src/ap/cases.js';
import { approvalRecorded } from '../src/ap/events.js';
import { startBoss, stopBoss } from '../src/boss.js';
import { CaseTransitionError } from '../src/casTransition.js';
import { JOBS, startWorker } from '../src/index.js';
import { createBossDatabase, SKIP_WITHOUT_DB, waitFor, type BossDatabase } from './helpers.js';

const READY = 'F-MD-2026-55302';
const NEEDS_APPROVAL = 'F-ZP-2026-01184';
const HELD = 'F-MD-2026-55271';
const DECIDED = ['held', 'needs_approval', 'ready', 'approved'];
const OPTS = { skip: SKIP_WITHOUT_DB, timeout: 300_000 };

interface CaseRow {
  id: string;
  invoice_no: string | null;
  state: string;
  version: number;
  amount: Minor | null;
  supplier_id: string | null;
}

interface Demo {
  t: BossDatabase;
  demo: DemoTenant;
  user: string;
  payerAccountId: string;
  tenant: <T>(fn: (trx: Tx) => Promise<T>) => Promise<T>;
  byNo: () => Promise<Map<string, CaseRow>>;
  approve: () => Promise<void>; // the owner approves F-ZP-2026-01184 (above the limit)
  waitState: (invoiceNo: string, state: string) => Promise<void>;
  setAccountStatus: (supplierId: string, status: 'confirmed' | 'pending_confirmation') => Promise<void>;
}

async function withDemo(fn: (d: Demo) => Promise<void>): Promise<void> {
  const t = await createBossDatabase();
  try {
    const demo = await seedDemo(t.app, t.admin); // with readings: the cases wait in matching
    await startBoss({ connectionString: t.appUrl, schedule: false });
    await startWorker(t.app, JOBS, { pollingIntervalSeconds: 0.5 });
    const tenant = <T>(f: (trx: Tx) => Promise<T>) => withTenant(t.app, demo.orgId, f);
    const cases = () => tenant((trx) => trx.selectFrom('ap_case').select(['id', 'invoice_no', 'state', 'version', 'amount', 'supplier_id']).orderBy('id').execute());
    const byNo = async () => new Map((await cases()).map((c) => [c.invoice_no!, c]));
    const waitState = (invoiceNo: string, state: string) => waitFor(`${invoiceNo} to be ${state}`, async () => (await byNo()).get(invoiceNo)?.state === state);

    await tenant(async (trx) => {
      for (const id of demo.caseIds.values()) await matchCase.send(trx, newMatchRun(demo.orgId, id, 1));
    });
    await waitFor('every case to be decided', async () => (await cases()).every((c) => DECIDED.includes(c.state)));
    const start = await byNo();
    assert.equal(start.get(READY)?.state, 'ready');
    assert.equal(start.get(NEEDS_APPROVAL)?.state, 'needs_approval');
    assert.equal(start.get(HELD)?.state, 'held');

    const payer = await tenant((trx) => trx.selectFrom('company_bank_account').select('id').where('company_id', '=', demo.companyId).where('is_default', '=', true).executeTakeFirstOrThrow());
    const approve = async () => {
      const c = (await byNo()).get(NEEDS_APPROVAL)!;
      await tenant(async (trx) => {
        const a = await trx
          .insertInto('approval')
          .values({ org_id: demo.orgId, case_id: c.id, case_version: c.version, decision: 'approved', user_id: demo.ownerId, amount: c.amount! })
          .returning('id')
          .executeTakeFirstOrThrow();
        await approvalRecorded(trx, { orgId: demo.orgId, approvalId: a.id });
      });
      await waitState(NEEDS_APPROVAL, 'approved');
    };
    const setAccountStatus = (supplierId: string, status: 'confirmed' | 'pending_confirmation') =>
      tenant(async (trx) => {
        await trx.updateTable('supplier_bank_account').set({ status }).where('supplier_id', '=', supplierId).execute();
      });

    await fn({ t, demo, user: demo.ownerId, payerAccountId: payer.id, tenant, byNo, approve, waitState, setAccountStatus });
  } finally {
    await stopBoss();
    await t.drop();
  }
}

const refused =
  (pattern: RegExp) =>
  (e: unknown): boolean => {
    assert.ok(e instanceof BatchError, String(e));
    assert.equal(e.status, 409);
    assert.match(e.reasons.join('\n'), pattern);
    return true;
  };

const today = () => belgradeLocal(new Date()).date;

test('the demo’s ready and approved cases are batched, exported and paid, with an audit row for every step', OPTS, async () => {
  await withDemo(async (d) => {
    await d.approve();
    const m = await d.byNo();
    const ready = m.get(READY)!;
    const approved = m.get(NEEDS_APPROVAL)!;

    const listed = await d.tenant((trx) => payableCases(trx, d.demo.companyId));
    assert.deepEqual(listed.map((c) => c.id).sort(), [ready.id, approved.id].sort());

    const { batchId, orderIds } = await d.tenant((trx) => createBatch(trx, { companyId: d.demo.companyId, payerAccountId: d.payerAccountId, caseIds: [ready.id, approved.id], userId: d.user }));
    assert.equal(orderIds.length, 2);
    const batched = await d.byNo();
    assert.equal(batched.get(READY)?.state, 'in_payment_batch');
    assert.equal(batched.get(NEEDS_APPROVAL)?.state, 'in_payment_batch');
    assert.deepEqual(await d.tenant((trx) => payableCases(trx, d.demo.companyId)), []);

    // One order per invoice: the amount in para with its sources, the supplier's confirmed account, the invoice number as reference.
    const summary = await d.tenant((trx) => batchSummary(trx, batchId));
    assert.equal(summary.batch.status, 'draft');
    assert.equal(summary.total, ready.amount! + approved.amount!);
    for (const o of summary.orders) {
      const c = o.case_id === ready.id ? ready : approved;
      const account = await d.tenant((trx) =>
        trx.selectFrom('supplier_bank_account').select(['id', 'account_number', 'status']).where('supplier_id', '=', c.supplier_id!).executeTakeFirstOrThrow()
      );
      assert.equal(o.amount, c.amount);
      assert.equal(o.reference, c.invoice_no);
      assert.equal(o.supplier_bank_account_id, account.id);
      assert.equal(o.recipient_account, account.account_number);
      assert.equal(account.status, 'confirmed');
      assert.equal(o.case_state, o.case_id === ready.id ? 'ready' : 'approved');
      assert.ok(o.sources.length >= 2);
      assert.ok(o.sources.some((s) => s.locator.kind === 'row' && s.locator.table === 'supplier_bank_account'));
      assert.ok(o.sources.some((s) => s.quote !== undefined && s.documentId !== undefined));
    }

    const exported = await d.tenant((trx) => exportBatch(trx, { batchId, userId: d.user }));
    assert.equal(exported.status, 'exported');
    assert.deepEqual(exported.dropped, []);
    assert.equal(exported.total, summary.total);
    assert.deepEqual(exported.orders.map((o) => o.status).sort(), ['approved', 'ready']);
    const csv = buildPaymentCsv(exported.orders);
    assert.match(csv, /DRAFT – NOT SENT\. Synthetic data, not financial advice\./);
    assert.ok(csv.includes(READY) && csv.includes(NEEDS_APPROVAL));

    // An exported batch takes no new cases.
    await assert.rejects(
      d.tenant((trx) => addToBatch(trx, { batchId, caseId: ready.id, userId: d.user })),
      (e: unknown) => e instanceof BatchError && e.status === 409
    );

    assert.deepEqual(await d.tenant((trx) => markBatchPaid(trx, { batchId, userId: d.user, paidOn: today() })), { batchStatus: 'paid' });
    const paid = await d.byNo();
    assert.equal(paid.get(READY)?.state, 'paid');
    assert.equal(paid.get(NEEDS_APPROVAL)?.state, 'paid');
    const after = await d.tenant((trx) => batchSummary(trx, batchId));
    assert.equal(after.batch.status, 'paid');
    assert.equal(after.batch.paid_on, today());
    assert.ok(after.orders.every((o) => o.paid_on === today() && o.paid_by === d.user));

    // Every step is in audit_log with the user.
    const batchAudit = await d.tenant((trx) => auditTrail(trx, { entity: 'payment_batch', id: batchId }));
    assert.deepEqual(batchAudit.map((a) => a.action).sort(), ['payment_batch.create', 'payment_batch.export', 'payment_batch.mark_paid']);
    assert.ok(batchAudit.every((a) => a.actor_kind === 'user' && a.actor_user_id === d.user));
    for (const c of [ready, approved]) {
      const caseAudit = await d.tenant((trx) => auditTrail(trx, { entity: 'ap_case', id: c.id }));
      const mine = caseAudit.filter((a) => a.action.startsWith('case.') && a.actor_user_id === d.user).map((a) => a.action);
      assert.ok(mine.includes('case.add_to_batch') && mine.includes('case.mark_paid'), JSON.stringify(mine));
    }

    // A paid case can't be paid again.
    await assert.rejects(
      d.tenant((trx) => createBatch(trx, { companyId: d.demo.companyId, payerAccountId: d.payerAccountId, caseIds: [ready.id], userId: d.user })),
      refused(/case is paid/)
    );
  });
});

test('a held or needs_approval case can’t be added (409)', OPTS, async () => {
  await withDemo(async (d) => {
    const m = await d.byNo();
    const held = m.get(HELD)!;
    const needs = m.get(NEEDS_APPROVAL)!;

    await assert.rejects(
      d.tenant((trx) => createBatch(trx, { companyId: d.demo.companyId, payerAccountId: d.payerAccountId, caseIds: [held.id], userId: d.user })),
      refused(/case is held/)
    );
    // The refused batch rolled back with its transaction.
    assert.equal(await d.tenant(async (trx) => (await trx.selectFrom('payment_batch').select('id').execute()).length), 0);

    const { batchId } = await d.tenant((trx) => createBatch(trx, { companyId: d.demo.companyId, payerAccountId: d.payerAccountId, caseIds: [], userId: d.user }));
    await assert.rejects(d.tenant((trx) => addToBatch(trx, { batchId, caseId: needs.id, userId: d.user })), refused(/case is needs_approval/));
    await assert.rejects(d.tenant((trx) => addToBatch(trx, { batchId, caseId: held.id, userId: d.user })), refused(/case is held/));

    const after = await d.byNo();
    assert.equal(after.get(HELD)?.state, 'held');
    assert.equal(after.get(NEEDS_APPROVAL)?.state, 'needs_approval');
    assert.equal(await d.tenant(async (trx) => (await trx.selectFrom('payment_order').select('id').execute()).length), 0);
    // An empty batch can't be exported.
    await assert.rejects(d.tenant((trx) => exportBatch(trx, { batchId, userId: d.user })), (e: unknown) => e instanceof BatchError && e.status === 409);
  });
});

test('a case whose supplier account became pending is refused, and dropped at export with the reason', OPTS, async () => {
  await withDemo(async (d) => {
    await d.approve();
    const m = await d.byNo();
    const ready = m.get(READY)!;
    const approved = m.get(NEEDS_APPROVAL)!;
    assert.notEqual(ready.supplier_id, approved.supplier_id);

    // Pending before it is added: refused, the case stays ready.
    await d.setAccountStatus(ready.supplier_id!, 'pending_confirmation');
    await assert.rejects(
      d.tenant((trx) => createBatch(trx, { companyId: d.demo.companyId, payerAccountId: d.payerAccountId, caseIds: [ready.id], userId: d.user })),
      refused(/is pending_confirmation/)
    );
    assert.equal((await d.byNo()).get(READY)?.state, 'ready');
    await d.setAccountStatus(ready.supplier_id!, 'confirmed');

    // Pending after it is added: dropped at export, the bookkeeper sees why.
    const { batchId } = await d.tenant((trx) => createBatch(trx, { companyId: d.demo.companyId, payerAccountId: d.payerAccountId, caseIds: [ready.id, approved.id], userId: d.user }));
    await d.setAccountStatus(approved.supplier_id!, 'pending_confirmation');
    const exported = await d.tenant((trx) => exportBatch(trx, { batchId, userId: d.user }));
    assert.equal(exported.status, 'exported');
    assert.deepEqual(
      exported.orders.map((o) => o.reference),
      [READY]
    );
    assert.equal(exported.total, ready.amount);
    assert.equal(exported.dropped.length, 1);
    assert.equal(exported.dropped[0]!.caseId, approved.id);
    assert.match(exported.dropped[0]!.reasons.join('\n'), /pending_confirmation/);

    const order = await d.tenant((trx) => trx.selectFrom('payment_order').selectAll().where('case_id', '=', approved.id).executeTakeFirstOrThrow());
    assert.match(order.removed_reason ?? '', /^dropped at export: .*pending_confirmation/);
    assert.equal(order.removed_by, d.user);
    const drop = (await d.tenant((trx) => auditTrail(trx, { entity: 'ap_case', id: approved.id }))).find((a) => a.action === 'case.drop_from_batch');
    assert.ok(drop);
    assert.equal(drop.actor_user_id, d.user);

    // Back to approved, then matched again on its current inputs: the bank_account check now holds it.
    await d.waitState(NEEDS_APPROVAL, 'held');
    const last = await d.tenant((trx) =>
      trx.selectFrom('decision_log').select(['decision', 'reasons']).where('case_id', '=', approved.id).orderBy('decided_at', 'desc').limit(1).executeTakeFirstOrThrow()
    );
    assert.equal(last.decision, 'held');
    assert.ok(last.reasons.some((r) => r.startsWith('bank_account')), JSON.stringify(last.reasons));
    assert.equal((await d.byNo()).get(READY)?.state, 'in_payment_batch');
  });
});

test('removing a case and cancelling a batch return the cases; a batch with a paid order can’t be cancelled', OPTS, async () => {
  await withDemo(async (d) => {
    await d.approve();
    const m = await d.byNo();
    const ready = m.get(READY)!;
    const approved = m.get(NEEDS_APPROVAL)!;
    const create = () => d.tenant((trx) => createBatch(trx, { companyId: d.demo.companyId, payerAccountId: d.payerAccountId, caseIds: [ready.id, approved.id], userId: d.user }));

    const first = await create();
    await d.tenant((trx) => removeFromBatch(trx, { batchId: first.batchId, caseId: ready.id, userId: d.user, reason: 'pay next week' }));
    assert.equal((await d.byNo()).get(READY)?.state, 'ready');
    await d.tenant((trx) => cancelBatch(trx, { batchId: first.batchId, userId: d.user, reason: 'wrong payer account' }));
    const back = await d.byNo();
    assert.equal(back.get(READY)?.state, 'ready');
    assert.equal(back.get(NEEDS_APPROVAL)?.state, 'approved');
    const cancelled = await d.tenant((trx) => batchSummary(trx, first.batchId));
    assert.equal(cancelled.batch.status, 'cancelled');
    assert.equal(cancelled.batch.cancelled_by, d.user);
    assert.deepEqual(cancelled.orders, []);
    const actions = (await d.tenant((trx) => auditTrail(trx, { entity: 'payment_batch', id: first.batchId }))).map((a) => a.action).sort();
    assert.deepEqual(actions, ['payment_batch.cancel', 'payment_batch.create']);

    // Both can go into a new batch; one order paid, the batch can't be cancelled any more.
    const second = await create();
    await d.tenant((trx) => exportBatch(trx, { batchId: second.batchId, userId: d.user }));
    assert.deepEqual(await d.tenant((trx) => markOrderPaid(trx, { orderId: second.orderIds[0]!, userId: d.user, paidOn: today() })), { batchStatus: 'exported' });
    await assert.rejects(d.tenant((trx) => cancelBatch(trx, { batchId: second.batchId, userId: d.user })), refused(/already marked paid/));
    assert.deepEqual(await d.tenant((trx) => markOrderPaid(trx, { orderId: second.orderIds[1]!, userId: d.user, paidOn: today() })), { batchStatus: 'paid' });
    const paid = await d.byNo();
    assert.equal(paid.get(READY)?.state, 'paid');
    assert.equal(paid.get(NEEDS_APPROVAL)?.state, 'paid');
  });
});

test('one case can’t be in two batches, even when two bookkeepers add it at once', OPTS, async () => {
  await withDemo(async (d) => {
    const ready = (await d.byNo()).get(READY)!;
    const draft = () => d.tenant((trx) => createBatch(trx, { companyId: d.demo.companyId, payerAccountId: d.payerAccountId, caseIds: [], userId: d.user }));
    const a = await draft();
    const b = await draft();

    const results = await Promise.allSettled([
      d.tenant((trx) => addToBatch(trx, { batchId: a.batchId, caseId: ready.id, userId: d.user })),
      d.tenant((trx) => addToBatch(trx, { batchId: b.batchId, caseId: ready.id, userId: d.user })),
    ]);
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    const lost = results.find((r): r is PromiseRejectedResult => r.status === 'rejected')!.reason as unknown;
    assert.ok(
      (lost instanceof BatchError && lost.status === 409) || (lost instanceof CaseTransitionError && lost.reason === 'stale') || (lost as { code?: string }).code === '23505',
      String(lost)
    );
    const orders = await d.tenant((trx) => trx.selectFrom('payment_order').selectAll().where('case_id', '=', ready.id).where('removed_at', 'is', null).execute());
    assert.equal(orders.length, 1);
    assert.equal((await d.byNo()).get(READY)?.state, 'in_payment_batch');

    // Under the row lock and the state compare-and-set, the database refuses a second open order for the case.
    const o = orders[0]!;
    const other = o.batch_id === a.batchId ? b.batchId : a.batchId;
    await assert.rejects(
      d.tenant((trx) =>
        trx
          .insertInto('payment_order')
          .values({
            org_id: o.org_id,
            batch_id: other,
            case_id: o.case_id,
            supplier_bank_account_id: o.supplier_bank_account_id,
            recipient_name: o.recipient_name,
            recipient_account: o.recipient_account,
            amount: o.amount,
            reference: o.reference,
            payment_code: o.payment_code,
            purpose: o.purpose,
            value_date: o.value_date,
            case_version: o.case_version,
            case_state: o.case_state,
            sources: toJsonb(o.sources),
            added_by: d.user,
          })
          .execute()
      ),
      (e: unknown) => (e as { code?: string }).code === '23505'
    );
  });
});
