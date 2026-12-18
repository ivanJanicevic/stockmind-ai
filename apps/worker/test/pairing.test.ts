// E10-T2 acceptance on the seeded demo tenant: pairing by supplier PIB +
// delivery-note number with the real Pairer (ap/pairing.ts, the default; no
// test pairer). The exact-reference path for all 7 demo cases is in
// pipeline.test.ts. Here: an ambiguous pair (two receipts with one number), an
// invoice with no reference, a person confirming the pair (audited), and one
// invoice for two receipts. A fake provider answers as the recorded clerks
// (test/ideal.ts), with a per-test change to some invoice readings.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { DocumentInput } from '../../../packages/agents/src/tasks/shared.js';
import type { InvoiceDoc, NoteDoc } from '../../../packages/domain/src/documents.js';
import { auditTrail } from '../../../packages/db/src/audit.js';
import { toJsonb } from '../../../packages/db/src/codec.js';
import { confirmReceipt, createReceipt } from '../../../packages/db/src/import/ap.js';
import { caseReceiptIds, pairingCandidates } from '../../../packages/db/src/repositories/pairing.js';
import { withTenant, type Tx } from '../../../packages/db/src/tx.js';
import { seedDemo, type DemoTenant } from '../../../scripts/seed-demo.js';
import { idealInvoice, idealNote } from '../../../test/ideal.js';
import { documentReceived, pairConfirmed, receiptConfirmed } from '../src/ap/events.js';
import { configurePipeline, type Provider } from '../src/ap/seams.js';
import { startBoss, stopBoss } from '../src/boss.js';
import { JOBS, startWorker } from '../src/index.js';
import { createBossDatabase, SKIP_WITHOUT_DB, waitFor, type BossDatabase } from './helpers.js';

const DECIDED = ['held', 'needs_approval', 'ready', 'approved'];

// Changes to the ideal invoice reading, by invoice number, set per test.
const tweaks = new Map<string, (doc: InvoiceDoc) => InvoiceDoc>();
let calls = 0;

const fakeProvider: Provider = async (task, input) => {
  calls += 1;
  const { text } = input as DocumentInput;
  let output: InvoiceDoc | NoteDoc = task.name === 'extract_invoice' ? idealInvoice(text) : idealNote(text);
  if (task.name === 'extract_invoice') {
    const tweak = tweaks.get((output as InvoiceDoc).invoiceNumber.value);
    if (tweak) output = tweak(output as InvoiceDoc);
  }
  return { ok: true, output: output as never, raw: toJsonb(output), callId: `fake-${calls}`, model: 'fake', usage: { inputTokens: 0, outputTokens: 0 }, costMicros: 0 };
};

interface Desk {
  demo: DemoTenant;
  tenant: <T>(fn: (trx: Tx) => Promise<T>) => Promise<T>;
  readNotes: (keys: string[]) => Promise<void>;
  confirmNote: (key: string) => Promise<string>; // the receipt id
  receiveInvoice: (key: string) => Promise<void>;
  caseOf: (invoiceNo: string) => Promise<{ id: string; state: string; state_reason: string | null; receipt_id: string | null } | undefined>;
  receiptCases: (receiptId: string) => Promise<{ id: string; state: string; state_reason: string | null; invoice_document_id: string | null }[]>;
}

async function openDesk(t: BossDatabase): Promise<Desk> {
  const demo = await seedDemo(t.app, t.admin, { readings: false });
  configurePipeline({
    provider: fakeProvider,
    storeOutput: async (orgId, callId, attempt) => ({ key: `org/${orgId}/agent_call/${callId}/${attempt}`, version: 'v1' }),
  });
  await startBoss({ connectionString: t.appUrl, schedule: false });
  await startWorker(t.app, JOBS, { pollingIntervalSeconds: 0.5 });

  const tenant = <T>(fn: (trx: Tx) => Promise<T>) => withTenant(t.app, demo.orgId, fn);
  const doc = (key: string) => {
    const d = demo.documents.get(key);
    if (!d) throw new Error(`no demo pair ${key}`);
    return d;
  };
  const noteReadings = () => tenant(async (trx) => (await trx.selectFrom('extraction').select('id').where('payload_kind', '=', 'delivery_note').execute()).length);

  return {
    demo,
    tenant,
    async readNotes(keys) {
      const before = await noteReadings();
      await tenant(async (trx) => {
        for (const key of keys) await documentReceived(trx, { orgId: demo.orgId, documentId: doc(key).note });
      });
      await waitFor('the notes to be read', async () => (await noteReadings()) === before + keys.length);
    },
    // The staff confirm what the note's reading says arrived.
    confirmNote: (key) =>
      tenant(async (trx) => {
        const noteDocumentId = doc(key).note;
        const e = await trx
          .selectFrom('extraction')
          .select('payload')
          .where('document_id', '=', noteDocumentId)
          .where('payload_kind', '=', 'delivery_note')
          .orderBy('created_at', 'desc')
          .executeTakeFirstOrThrow();
        const note = e.payload as NoteDoc;
        const supplier = await trx.selectFrom('supplier').select('id').where('company_id', '=', demo.companyId).where('pib', '=', note.supplierPib.value).executeTakeFirstOrThrow();
        const receiptId = await createReceipt(
          trx,
          { orgId: demo.orgId, companyId: demo.companyId },
          { locationId: demo.locationId, supplierId: supplier.id, note, noteDocumentId, itemIdsBySupplierCode: new Map(), createdBy: demo.receiverId }
        );
        await confirmReceipt(trx, receiptId, demo.receiverId);
        await receiptConfirmed(trx, { orgId: demo.orgId, receiptId });
        return receiptId;
      }),
    receiveInvoice: (key) => tenant(async (trx) => void (await documentReceived(trx, { orgId: demo.orgId, documentId: doc(key).invoice }))),
    caseOf: (invoiceNo) => tenant((trx) => trx.selectFrom('ap_case').select(['id', 'state', 'state_reason', 'receipt_id']).where('invoice_no', '=', invoiceNo).executeTakeFirst()),
    receiptCases: (receiptId) =>
      tenant((trx) => trx.selectFrom('ap_case').select(['id', 'state', 'state_reason', 'invoice_document_id']).where('receipt_id', '=', receiptId).orderBy('created_at').execute()),
  };
}

async function waitForState(desk: Desk, invoiceNo: string, states: string[]) {
  await waitFor(`${invoiceNo} to be ${states.join(' or ')}`, async () => states.includes((await desk.caseOf(invoiceNo))?.state ?? ''));
  return (await desk.caseOf(invoiceNo))!;
}

test('two confirmed receipts with the invoice’s note number: awaiting_pairing, never paired silently; a person pairs it, audited', { skip: SKIP_WITHOUT_DB, timeout: 300_000 }, async () => {
  const t = await createBossDatabase();
  try {
    tweaks.clear();
    const desk = await openDesk(t);
    const { demo } = desk;
    await desk.readNotes(['01']);
    // The same delivery note received twice (OT-2026-01184 on both receipts).
    const first = await desk.confirmNote('01');
    const second = await desk.confirmNote('01');
    await waitFor('both receipts to wait for their invoice', async () => (await desk.receiptCases(first)).length === 1 && (await desk.receiptCases(second)).length === 1);

    await desk.receiveInvoice('01');
    const c = await waitForState(desk, 'F-ZP-2026-01184', ['awaiting_pairing']);
    assert.match(c.state_reason ?? '', /2 confirmed receipts with delivery-note number OT-2026-01184/);
    assert.equal(c.receipt_id, null);
    assert.equal(await desk.tenant(async (trx) => (await trx.selectFrom('check_result').select('id').where('case_id', '=', c.id).execute()).length), 0);

    // The case view's candidates: both receipts, delivered on the issue date.
    const candidates = await desk.tenant((trx) => pairingCandidates(trx, c.id));
    assert.deepEqual(candidates.map((x) => x.receiptId).sort(), [first, second].sort());
    assert.ok(candidates.every((x) => x.daysFromIssue === 0 && x.noteNo === 'OT-2026-01184'));

    // The bookkeeper pairs the first one.
    await desk.tenant((trx) => pairConfirmed(trx, { orgId: demo.orgId, caseId: c.id, receiptIds: [first], userId: demo.ownerId, reason: 'the second receipt is a duplicate entry' }));
    const decided = await waitForState(desk, 'F-ZP-2026-01184', DECIDED);
    assert.equal(decided.state, 'needs_approval'); // as pinned for this invoice
    assert.equal(decided.receipt_id, first);
    assert.equal(decided.state_reason, null);

    // The first receipt's own waiting case was merged; the second one still waits.
    const [merged] = (await desk.receiptCases(first)).filter((x) => x.invoice_document_id === null);
    assert.equal(merged?.state, 'closed');
    assert.equal(merged?.state_reason, `merged into case ${c.id}`);
    assert.deepEqual(
      (await desk.receiptCases(second)).map((x) => x.state),
      ['awaiting_invoice']
    );

    // Audited with the person who paired it.
    const trail = await desk.tenant((trx) => auditTrail(trx, { entity: 'ap_case', id: c.id }));
    const paired = trail.find((a) => a.action === 'case.pair_confirmed');
    assert.ok(paired, 'the pairing is audited');
    assert.equal(paired.actor_kind, 'user');
    assert.equal(paired.actor_user_id, demo.ownerId);

    // Only a case awaiting pairing can be paired by hand.
    await assert.rejects(
      desk.tenant((trx) => pairConfirmed(trx, { orgId: demo.orgId, caseId: c.id, receiptIds: [second], userId: demo.ownerId })),
      /only a case awaiting pairing/
    );
  } finally {
    await stopBoss();
    await t.drop();
  }
});

test('an invoice with no delivery-note reference waits, then goes to awaiting_pairing with the receipt as a candidate; the confirmed pair is matched', { skip: SKIP_WITHOUT_DB, timeout: 300_000 }, async () => {
  const t = await createBossDatabase();
  try {
    tweaks.clear();
    tweaks.set('F-MD-2026-55302', (doc) => ({ ...doc, deliveryNote: { value: '', quote: '' } }));
    const desk = await openDesk(t);
    const { demo } = desk;
    await desk.readNotes(['06']);

    // No receipt of the supplier yet: nothing to choose from, the invoice waits.
    await desk.receiveInvoice('06');
    const waiting = await waitForState(desk, 'F-MD-2026-55302', ['awaiting_receipt']);
    assert.equal(waiting.receipt_id, null);

    // The receipt arrives: not paired by itself, but offered to a person.
    const receipt = await desk.confirmNote('06');
    const c = await waitForState(desk, 'F-MD-2026-55302', ['awaiting_pairing']);
    assert.match(c.state_reason ?? '', /cites no delivery note; 1 candidate/);
    await waitFor('the receipt to wait for an invoice', async () => (await desk.receiptCases(receipt)).some((x) => x.state === 'awaiting_invoice'));
    const candidates = await desk.tenant((trx) => pairingCandidates(trx, c.id));
    assert.equal(candidates.length, 1);
    assert.deepEqual(
      { receiptId: candidates[0]!.receiptId, noteNo: candidates[0]!.noteNo, shared: candidates[0]!.sharedCodes === candidates[0]!.invoiceCodes, days: candidates[0]!.daysFromIssue },
      { receiptId: receipt, noteNo: 'MD-OTP-55302', shared: true, days: 0 }
    );

    await desk.tenant((trx) => pairConfirmed(trx, { orgId: demo.orgId, caseId: c.id, receiptIds: [receipt], userId: demo.ownerId }));
    const decided = await waitForState(desk, 'F-MD-2026-55302', DECIDED);
    // The reading has no reference, so the checks hold it: a person's pair is checked like any other.
    assert.equal(decided.state, 'held');
    const failed = await desk.tenant((trx) => trx.selectFrom('check_result').select('name').where('case_id', '=', c.id).where('ok', '=', false).where('blocking', '=', true).execute());
    assert.ok(failed.some((f) => f.name === 'note_reference'));
    assert.ok((await desk.receiptCases(receipt)).some((x) => x.state === 'closed' && x.state_reason === `merged into case ${c.id}`));
  } finally {
    await stopBoss();
    await t.drop();
  }
});

test('one invoice citing two delivery notes pairs once both receipts are confirmed and is matched against both', { skip: SKIP_WITHOUT_DB, timeout: 300_000 }, async () => {
  const t = await createBossDatabase();
  try {
    tweaks.clear();
    tweaks.set('F-ZP-2026-01184', (doc) => ({ ...doc, deliveryNote: { ...doc.deliveryNote, value: 'OT-2026-01184, OT-2026-01197' } }));
    const desk = await openDesk(t);
    await desk.readNotes(['01', '05']);
    const first = await desk.confirmNote('01');
    await waitFor('the first receipt to wait for its invoice', async () => (await desk.receiptCases(first)).length === 1);

    // One of the two cited receipts is confirmed: the invoice waits for the other.
    await desk.receiveInvoice('01');
    await waitForState(desk, 'F-ZP-2026-01184', ['awaiting_receipt']);

    const second = await desk.confirmNote('05');
    const c = await waitForState(desk, 'F-ZP-2026-01184', DECIDED);
    assert.equal(c.receipt_id, first);
    assert.deepEqual(await desk.tenant((trx) => caseReceiptIds(trx, c.id)), [first, second]);
    assert.equal((await desk.receiptCases(second)).length, 0); // no case of its own
    const [merged] = await desk.receiptCases(first).then((xs) => xs.filter((x) => x.invoice_document_id === null));
    assert.equal(merged?.state, 'closed');

    const checks = await desk.tenant((trx) => trx.selectFrom('check_result').select(['name', 'ok', 'detail']).where('case_id', '=', c.id).orderBy('ordinal').execute());
    const reference = checks.find((x) => x.name === 'note_reference');
    assert.equal(reference?.ok, true, reference?.detail);
    assert.match(reference!.detail, /delivery notes are OT-2026-01184, OT-2026-01197/);
    // Delivered 20 + 20 against 20 invoiced: held on the quantity (and on the
    // reading, whose reference no longer matches its quote).
    assert.equal(c.state, 'held');
    assert.ok(checks.some((x) => x.name === 'quantity ZP-ESP-1000' && !x.ok));
  } finally {
    await stopBoss();
    await t.drop();
  }
});
