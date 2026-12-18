// E10-T6 acceptance: the manual reading fallback on the seeded demo tenant.
// A fake provider fails two invoice readings terminally (the others read as
// the recorded clerks, test/ideal.ts); the bookkeeper enters those invoices
// by hand, and each case reaches the same decision as with the recorded
// answer (the pinned map of pipeline.test.ts). One invoice's receipt is
// confirmed before its fields are entered, the other's after.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { DocumentInput } from '../../../packages/agents/src/tasks/shared.js';
import type { InvoiceDoc, NoteDoc } from '../../../packages/domain/src/documents.js';
import { minor } from '../../../packages/domain/src/money.js';
import type { SourceRef } from '../../../packages/domain/src/sources.js';
import { toJsonb } from '../../../packages/db/src/codec.js';
import { confirmReceipt, createReceipt } from '../../../packages/db/src/import/ap.js';
import { withTenant, type Tx } from '../../../packages/db/src/tx.js';
import { createTestDatabase } from '../../../packages/db/test/helpers.js';
import { seedDemo, type DemoTenant } from '../../../scripts/seed-demo.js';
import { idealInvoice, idealNote } from '../../../test/ideal.js';
import { documentReceived, receiptConfirmed } from '../src/ap/events.js';
import { enterReading } from '../src/ap/manualReading.js';
import { configurePipeline, type Pairer, type Provider } from '../src/ap/seams.js';
import { startBoss, stopBoss } from '../src/boss.js';
import { JOBS, startWorker } from '../src/index.js';
import { createBossDatabase, SKIP_WITHOUT_DB, waitFor } from './helpers.js';

const READY = 'F-MD-2026-55302'; // receipt confirmed before the fields are entered
const NEEDS_APPROVAL = 'F-ZP-2026-01184'; // fields entered before the receipt
const PINNED = { [READY]: 'ready', [NEEDS_APPROVAL]: 'needs_approval' };
const DECIDED = ['held', 'needs_approval', 'ready', 'approved'];

// Fails the reading of the given documents terminally; reads the rest as the recorded clerks.
const failingProvider =
  (unreadable: Set<string>): Provider =>
  async (task, input, ctx) => {
    if (unreadable.has(ctx.subjectId)) return { ok: false, callId: '', raw: '', error: { kind: 'invalid_output', retryable: false, detail: 'unreadable (test)' } };
    const { text } = input as DocumentInput;
    const output = task.name === 'extract_invoice' ? idealInvoice(text) : idealNote(text);
    return { ok: true, output: output as never, raw: toJsonb(output), callId: 'fake', model: 'fake', usage: { inputTokens: 0, outputTokens: 0 }, costMicros: 0 };
  };

// As pipeline.test.ts: pairs by the demo's document ids (E10-T2 stand-in).
function demoPairer(documents: DemoTenant['documents']): Pairer {
  const noteOf = new Map([...documents.values()].map((d) => [d.invoice, d.note]));
  const invoiceOf = new Map([...documents.values()].map((d) => [d.note, d.invoice]));
  return {
    async receiptForInvoice(trx, { documentId }) {
      const note = noteOf.get(documentId);
      if (!note) return null;
      const r = await trx.selectFrom('receipt').select('id').where('delivery_note_document_id', '=', note).where('status', '=', 'confirmed').executeTakeFirst();
      return r?.id ?? null;
    },
    async caseForReceipt(trx, { receiptId }) {
      const r = await trx.selectFrom('receipt').select('delivery_note_document_id').where('id', '=', receiptId).executeTakeFirstOrThrow();
      const invoice = r.delivery_note_document_id ? invoiceOf.get(r.delivery_note_document_id) : undefined;
      if (!invoice) return null;
      const c = await trx.selectFrom('ap_case').select('id').where('invoice_document_id', '=', invoice).executeTakeFirst();
      return c?.id ?? null;
    },
  };
}

async function confirmNote(trx: Tx, demo: DemoTenant, noteDocumentId: string): Promise<void> {
  const e = await trx.selectFrom('extraction').select('payload').where('document_id', '=', noteDocumentId).where('payload_kind', '=', 'delivery_note').executeTakeFirstOrThrow();
  const note = e.payload as NoteDoc;
  const supplier = await trx.selectFrom('supplier').select('id').where('company_id', '=', demo.companyId).where('pib', '=', note.supplierPib.value).executeTakeFirstOrThrow();
  const receiptId = await createReceipt(
    trx,
    { orgId: demo.orgId, companyId: demo.companyId },
    { locationId: demo.locationId, supplierId: supplier.id, note, noteDocumentId, itemIdsBySupplierCode: new Map(), createdBy: demo.receiverId }
  );
  await confirmReceipt(trx, receiptId, demo.receiverId);
  await receiptConfirmed(trx, { orgId: demo.orgId, receiptId });
}

const textOf = async (trx: Tx, documentId: string) =>
  (await trx.selectFrom('document_text').select('text').where('document_id', '=', documentId).orderBy('line_no').execute()).map((r) => r.text).join('\n');

// The pair of the invoice with this number.
async function pairOf(trx: Tx, demo: DemoTenant, invoiceNo: string): Promise<{ invoice: string; note: string }> {
  const d = await trx.selectFrom('document').select('id').where('kind', '=', 'invoice').where('number', '=', invoiceNo).executeTakeFirstOrThrow();
  const pair = [...demo.documents.values()].find((p) => p.invoice === d.id);
  assert.ok(pair, `no demo pair for ${invoiceNo}`);
  return pair;
}

test('a failed reading goes to manual entry, then to the same decision as the recorded answer, with audit rows', { skip: SKIP_WITHOUT_DB, timeout: 300_000 }, async () => {
  const t = await createBossDatabase();
  try {
    const demo = await seedDemo(t.app, t.admin, { readings: false });
    const tenant = <T>(fn: (trx: Tx) => Promise<T>) => withTenant(t.app, demo.orgId, fn);
    const ready = await tenant((trx) => pairOf(trx, demo, READY));
    const approval = await tenant((trx) => pairOf(trx, demo, NEEDS_APPROVAL));
    configurePipeline({
      provider: failingProvider(new Set([ready.invoice, approval.invoice])),
      pairer: demoPairer(demo.documents),
      storeOutput: async (orgId, callId, attempt) => ({ key: `org/${orgId}/agent_call/${callId}/${attempt}`, version: 'v1' }),
    });
    await startBoss({ connectionString: t.appUrl, schedule: false });
    await startWorker(t.app, JOBS, { pollingIntervalSeconds: 0.5 });
    const cases = () => tenant((trx) => trx.selectFrom('ap_case').select(['id', 'state', 'invoice_no', 'invoice_document_id', 'receipt_id', 'state_reason']).orderBy('id').execute());
    const caseOf = async (documentId: string) => (await cases()).find((c) => c.invoice_document_id === documentId);

    // The notes are read; the first invoice's receipt is confirmed before its invoice comes in.
    await tenant(async (trx) => {
      for (const p of [ready, approval]) await documentReceived(trx, { orgId: demo.orgId, documentId: p.note });
    });
    await waitFor('the notes to be read', async () => (await tenant((trx) => trx.selectFrom('extraction').select('id').execute())).length === 2);
    await tenant((trx) => confirmNote(trx, demo, ready.note));
    await waitFor('the receipt’s case', async () => (await cases()).some((c) => c.state === 'awaiting_invoice'));

    // Both invoice readings fail: fail closed, nothing is decided.
    await tenant(async (trx) => {
      for (const p of [ready, approval]) await documentReceived(trx, { orgId: demo.orgId, documentId: p.invoice });
    });
    await waitFor('two cases needing a manual reading', async () => (await cases()).filter((c) => c.state === 'needs_manual_reading').length === 2);
    assert.equal((await tenant((trx) => trx.selectFrom('decision_log').select('id').execute())).length, 0);

    // The bookkeeper enters both invoices as printed, quoting the text layer.
    const at = new Date('2026-12-18T10:00:00Z');
    for (const p of [ready, approval]) {
      const result = await tenant(async (trx) =>
        enterReading(trx, { orgId: demo.orgId, documentId: p.invoice, userId: demo.ownerId, reading: { kind: 'invoice', doc: idealInvoice(await textOf(trx, p.invoice)) }, at })
      );
      assert.equal(result.ok, true, JSON.stringify(result));
    }

    // With its receipt confirmed, the first is matched and decided; the receipt's
    // own case closes. The second waits for its receipt, then is decided too.
    await waitFor('the first case to be decided', async () => DECIDED.includes((await caseOf(ready.invoice))?.state ?? ''));
    await waitFor('the second case to await its receipt', async () => (await caseOf(approval.invoice))?.state === 'awaiting_receipt');
    await tenant((trx) => confirmNote(trx, demo, approval.note));
    await waitFor('the second case to be decided', async () => DECIDED.includes((await caseOf(approval.invoice))?.state ?? ''));

    const all = await cases();
    assert.deepEqual(Object.fromEntries(all.filter((c) => c.invoice_no).map((c) => [c.invoice_no, c.state])), PINNED);
    const closed = all.filter((c) => c.state === 'closed');
    assert.equal(closed.length, 1);
    assert.equal(closed[0]!.receipt_id, null);
    assert.match(closed[0]!.state_reason ?? '', /entered by hand/);

    // The readings are stored as manual, verified, with a user source per value.
    const readings = await tenant((trx) =>
      trx.selectFrom('extraction').select(['document_id', 'method', 'status', 'created_by', 'payload']).where('payload_kind', '=', 'invoice').execute()
    );
    assert.equal(readings.length, 2);
    for (const r of readings) {
      assert.deepEqual({ method: r.method, status: r.status, created_by: r.created_by }, { method: 'manual', status: 'verified', created_by: demo.ownerId });
      const { sources, ...doc } = r.payload as InvoiceDoc & { sources: Record<string, SourceRef> };
      assert.equal(Object.keys(sources).length, 8 + doc.lines.length);
      for (const ref of Object.values(sources)) {
        assert.deepEqual(ref.locator, { kind: 'user', userId: demo.ownerId, at: at.toISOString() });
        assert.equal(ref.documentId, r.document_id);
        assert.ok(ref.quote);
      }
    }

    // The manual entries are audited on the document and on the case, and in the case's history.
    const audits = await tenant((trx) => trx.selectFrom('audit_log').select(['action', 'entity_type', 'entity_id', 'actor_user_id']).where('action', 'like', '%.reading_entered').execute());
    const caseIds = await Promise.all([ready, approval].map(async (p) => (await caseOf(p.invoice))!.id));
    assert.deepEqual(
      audits.map((a) => `${a.action} ${a.entity_id}`).sort(),
      [...[ready.invoice, approval.invoice].map((id) => `document.reading_entered ${id}`), ...caseIds.map((id) => `case.reading_entered ${id}`)].sort()
    );
    assert.ok(audits.every((a) => a.actor_user_id === demo.ownerId));
    const moves = await tenant((trx) =>
      trx.selectFrom('domain_event').select(['entity_id', 'payload']).where('type', '=', 'case.transitioned').where('entity_id', 'in', caseIds).execute()
    );
    const events = (caseId: string) => moves.filter((m) => m.entity_id === caseId).map((m) => (m.payload as { event: string }).event);
    assert.ok(events(caseIds[0]!).includes('fields_entered'));
    assert.ok(events(caseIds[1]!).includes('invoice_awaiting_receipt'));
    assert.ok(events(caseIds[1]!).includes('document_paired'));
  } finally {
    await stopBoss();
    await t.drop();
  }
});

test('manual values that contradict the text layer are rejected and nothing is stored', { skip: SKIP_WITHOUT_DB, timeout: 120_000 }, async () => {
  const t = await createTestDatabase();
  try {
    const demo = await seedDemo(t.app, t.admin, { readings: false });
    const pair = await withTenant(t.app, demo.orgId, (trx) => pairOf(trx, demo, READY));
    const result = await withTenant(t.app, demo.orgId, async (trx) => {
      const doc = idealInvoice(await textOf(trx, pair.invoice));
      const wrong: InvoiceDoc = {
        ...doc,
        totalAmount: { ...doc.totalAmount, value: minor(doc.totalAmount.value + 100n) }, // one dinar more than printed
        supplierAccount: { value: '160-0000000000000-00', quote: 'Tekući račun: 160-0000000000000-00' }, // not on the invoice
      };
      return enterReading(trx, { orgId: demo.orgId, documentId: pair.invoice, userId: demo.ownerId, reading: { kind: 'invoice', doc: wrong } });
    });
    assert.equal(result.ok, false);
    assert.ok(!result.ok && result.problems.some((p) => p.startsWith('Total to pay: read')));
    assert.ok(!result.ok && result.problems.some((p) => p.startsWith('Bank account: the quoted text')));

    const stored = await withTenant(t.app, demo.orgId, async (trx) => ({
      extractions: (await trx.selectFrom('extraction').select('id').where('document_id', '=', pair.invoice).execute()).length,
      audits: (await trx.selectFrom('audit_log').select('id').where('action', '=', 'document.reading_entered').execute()).length,
    }));
    assert.deepEqual(stored, { extractions: 0, audits: 0 });
  } finally {
    await t.drop();
  }
});
