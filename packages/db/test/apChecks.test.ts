// E10-T3 on the database: loadMatchInputs / loadTwoWayInputs feed the new
// checks from the stored cases, payment batches, supplier accounts and
// recurring expenses, and loadMissingDocuments rebuilds the missing-documents
// report by key lookups. The pure checks are in test/apChecks.test.ts.

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { blockingFailures, decide, matchInvoice, matchTwoWay, type Check } from '../../domain/src/ap.js';
import type { InvoiceDoc } from '../../domain/src/documents.js';
import { minor, toRsdNumber } from '../../domain/src/money.js';
import { seedDemo, type DemoTenant } from '../../../scripts/seed-demo.js';
import { toJsonb } from '../src/codec.js';
import { createApCase } from '../src/import/ap.js';
import { insertDocument, insertDocumentText, insertExtraction } from '../src/import/documents.js';
import { accountSeenOnInvoice, confirmSupplierAccount, loadMatchInputs, loadMissingDocuments, loadTwoWayInputs } from '../src/repositories/index.js';
import type { ApCaseState, CaseMatchType } from '../src/schema.js';
import { withTenant, type Tx } from '../src/tx.js';
import { createTestDatabase, SKIP_WITHOUT_DB, validAccount, type TestDatabase } from './helpers.js';

const named = (checks: Check[], name: string) => checks.find((x) => x.name === name)!;
const rowOf = (x: Check, table: string) => x.sources.find((s) => s.locator.kind === 'row' && s.locator.table === table && s.locator.id !== '');

describe('E10-T3 checks on the seeded demo tenant', { skip: SKIP_WITHOUT_DB }, () => {
  let t: TestDatabase;
  let demo: DemoTenant;
  let copies = 0;
  const tenant = <T>(fn: (trx: Tx) => Promise<T>) => withTenant(t.app, demo.orgId, fn);
  const inputOf = (caseId: string) => tenant(async (trx) => (await loadMatchInputs(trx, caseId))!);
  const caseOf = (ref: string) => tenant((trx) => trx.selectFrom('ap_case').selectAll().where('id', '=', demo.caseIds.get(ref)!).executeTakeFirstOrThrow());

  // A second upload of a demo case's invoice: new bytes (a fresh scan; the
  // same bytes are already one document by sha256), the same text and
  // reading, optionally under another number, as a new case.
  async function copyInvoice(ref: string, o: { renumber?: string; matchType?: CaseMatchType; state?: ApCaseState; receipt?: boolean } = {}): Promise<string> {
    const c = await caseOf(ref);
    return tenant(async (trx) => {
      const e = await trx.selectFrom('extraction').select('payload').where('id', '=', c.invoice_extraction_id!).executeTakeFirstOrThrow();
      let invoice = e.payload as InvoiceDoc;
      let text = (await trx.selectFrom('document_text').select('text').where('document_id', '=', c.invoice_document_id!).where('layer', '=', 'pdf_text').orderBy('line_no').execute())
        .map((r) => r.text)
        .join('\n');
      if (o.renumber) {
        const from = invoice.invoiceNumber.value;
        text = text.replaceAll(from, o.renumber);
        invoice = { ...invoice, invoiceNumber: { value: o.renumber, quote: invoice.invoiceNumber.quote.replaceAll(from, o.renumber) } };
      }
      copies += 1;
      const documentId = await insertDocument(trx, demo, {
        kind: 'invoice',
        channel: 'upload',
        bytes: Buffer.from(`scan ${copies}\n${text}`),
        mediaType: 'application/pdf',
        supplierId: c.supplier_id!,
        number: invoice.invoiceNumber.value,
        receivedBy: demo.ownerId,
      });
      await insertDocumentText(trx, demo.orgId, documentId, 'pdf_text', text);
      const extractionId = await insertExtraction(trx, demo.orgId, documentId, { method: 'manual', kind: 'invoice', payload: invoice, problems: [], createdBy: demo.ownerId });
      return createApCase(trx, demo, {
        locationId: demo.locationId,
        supplierId: c.supplier_id!,
        matchType: o.matchType ?? 'three_way',
        state: o.state ?? 'matching',
        invoiceDocumentId: documentId,
        invoiceExtractionId: extractionId,
        ...(o.receipt === false ? {} : { receiptId: c.receipt_id! }),
        invoiceNo: invoice.invoiceNumber.value,
        registerNo: c.register_no!,
        amount: invoice.totalAmount.value,
        issueDate: invoice.issueDate.value,
        dueDate: invoice.dueDate.value,
      });
    });
  }

  before(async () => {
    t = await createTestDatabase();
    demo = await seedDemo(t.app, t.admin);
  });
  after(() => t?.drop());

  test('missing documents: the three register invoices with no document, and an invoice waiting for its receipt', async () => {
    const q = { from: '2026-01-01', to: '2026-12-31', asOf: '2026-12-31', afterDays: 0 };
    const register = (await tenant((trx) => loadMissingDocuments(trx, demo.companyId, q))).map((m) => [m.check, m.kind, m.number, toRsdNumber(m.amount!)]);
    assert.deepEqual(
      register.sort((a, b) => String(a[2]).localeCompare(String(b[2]))),
      [
        ['missing_invoice', 'register', 'F-MD-2026-55390', 15523.2],
        ['missing_invoice', 'register', 'F-ZP-2026-01262', 44040],
        ['missing_invoice', 'register', 'R-47/2026', 8668],
      ]
    );

    const waiting = await copyInvoice('03', { renumber: 'F-MD-2026-70001', state: 'awaiting_receipt', receipt: false });
    const rows = await tenant((trx) => loadMissingDocuments(trx, demo.companyId, q));
    const receipt = rows.find((r) => r.check === 'missing_receipt')!;
    assert.equal(receipt.number, 'F-MD-2026-70001');
    assert.ok(receipt.sources.some((s) => s.locator.kind === 'row' && s.locator.id === waiting));
    assert.equal(rows.length, 4);
    assert.ok(rows.every((r) => r.sources.length > 0));
    // Not yet waiting a year: filtered by afterDays.
    assert.deepEqual(await tenant((trx) => loadMissingDocuments(trx, demo.companyId, { ...q, afterDays: 365 })), []);
  });

  test('the same invoice uploaded twice: the second is held on duplicate_invoice, the first keeps passing', async () => {
    const first = demo.caseIds.get('06')!;
    const second = await copyInvoice('06');
    const m = await inputOf(second);
    const dup = named(matchInvoice(m), 'duplicate_invoice');
    assert.deepEqual([dup.ok, dup.blocking], [false, true]);
    assert.equal(rowOf(dup, 'ap_case')?.locator.kind === 'row' && rowOf(dup, 'ap_case')?.locator.id, first);
    assert.deepEqual(blockingFailures({ checks: matchInvoice(m) }).map((x) => x.name), ['duplicate_invoice']);
    assert.equal(decide({ id: second, invoice: m.invoice.doc, note: m.receipt.doc, errors: [], checks: matchInvoice(m) }, m.policy), 'held');

    const original = await inputOf(first);
    assert.equal(named(matchInvoice(original), 'duplicate_invoice').ok, true, 'a later upload does not hold the earlier one');
    assert.equal(decide({ id: first, invoice: original.invoice.doc, note: original.receipt.doc, errors: [], checks: matchInvoice(original) }, original.policy), 'ready');

    // Another number, same amount and day: only a warning.
    const renumbered = await inputOf(await copyInvoice('06', { renumber: 'F-MD-2026-55999' }));
    const checks = matchInvoice(renumbered);
    assert.equal(named(checks, 'duplicate_invoice').ok, true);
    assert.deepEqual([named(checks, 'duplicate_amount').ok, named(checks, 'duplicate_amount').blocking], [false, false]);
  });

  test('already_paid: an invoice whose number is in a paid batch is held', async () => {
    const paidCase = await caseOf('08');
    const orderId = await tenant(async (trx) => {
      const payer = await trx.selectFrom('company_bank_account').select('id').where('company_id', '=', demo.companyId).where('is_default', '=', true).executeTakeFirstOrThrow();
      const batch = await trx
        .insertInto('payment_batch')
        .values({ org_id: demo.orgId, company_id: demo.companyId, payer_account_id: payer.id, status: 'paid', created_by: demo.ownerId, paid_by: demo.ownerId, paid_at: new Date(), paid_on: '2026-12-10' })
        .returning('id')
        .executeTakeFirstOrThrow();
      const order = await trx
        .insertInto('payment_order')
        .values({
          org_id: demo.orgId,
          batch_id: batch.id,
          case_id: paidCase.id,
          recipient_name: 'Dobavljač (izmišljeno)',
          recipient_account: validAccount('160', '808'),
          amount: paidCase.amount!,
          reference: paidCase.invoice_no!,
          payment_code: '221',
          purpose: 'Plaćanje računa (sintetički)',
          value_date: '2026-12-10',
          case_version: paidCase.version,
          case_state: 'ready',
          sources: toJsonb([{ locator: { kind: 'row', table: 'ap_case', id: paidCase.id } }]),
          added_by: demo.ownerId,
          paid_on: '2026-12-10',
          paid_by: demo.ownerId,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      return order.id;
    });

    const again = await inputOf(await copyInvoice('08'));
    const paid = named(matchInvoice(again), 'already_paid');
    assert.deepEqual([paid.ok, paid.blocking], [false, true]);
    assert.equal(rowOf(paid, 'payment_order')?.locator.kind === 'row' && rowOf(paid, 'payment_order')?.locator.id, orderId);

    const other = await inputOf(demo.caseIds.get('01')!);
    assert.equal(named(matchInvoice(other), 'already_paid').ok, true, 'another supplier’s invoice is not paid');
  });

  test('bank_account_changed: a new account holds, stays held while pending, and passes once a person confirms it', async () => {
    const c = await caseOf('04');
    const supplierId = c.supplier_id!;
    assert.equal(named(matchInvoice(await inputOf(c.id)), 'bank_account_changed').ok, true);

    // The account on file becomes another one: the invoice's account is new to us.
    await tenant((trx) => trx.updateTable('supplier_bank_account').set({ account_number: validAccount('160', '4343') }).where('supplier_id', '=', supplierId).execute());
    const changed = await inputOf(c.id);
    const first = named(matchInvoice(changed), 'bank_account_changed');
    assert.deepEqual([first.ok, first.blocking], [false, true]);
    assert.match(first.detail, /seen for the first time/);

    const seen = (await tenant((trx) => accountSeenOnInvoice(trx, supplierId, changed)))!;
    const pending = named(matchInvoice(await inputOf(c.id)), 'bank_account_changed');
    assert.equal(pending.ok, false);
    assert.match(pending.detail, /waiting for confirmation/);
    assert.equal(rowOf(pending, 'supplier_bank_account')?.locator.kind === 'row' && rowOf(pending, 'supplier_bank_account')?.locator.id, seen.id);

    await tenant((trx) => confirmSupplierAccount(trx, { userId: demo.ownerId }, seen.id, 'called the supplier on the number on file'));
    const checks = matchInvoice(await inputOf(c.id));
    assert.equal(named(checks, 'bank_account_changed').ok, true);
    assert.equal(named(checks, 'bank_account').ok, true);
  });

  test('two-way: a recurring supplier’s invoice is matched against its recurring expense, with no receipt', async () => {
    const c = await caseOf('06');
    const caseId = await copyInvoice('06', { renumber: 'F-MD-2026-60001', matchType: 'two_way_recurring', receipt: false });
    const expenseId = await tenant(async (trx) => {
      const r = await trx
        .insertInto('recurring_expense')
        .values({ org_id: demo.orgId, company_id: demo.companyId, supplier_id: c.supplier_id!, category: 'mlečni paket (sintetički)', expected_amount: c.amount!, tolerance: minor(0n), valid_from: '2026-01-01' })
        .returning('id')
        .executeTakeFirstOrThrow();
      return r.id;
    });
    const load = () => tenant(async (trx) => (await loadTwoWayInputs(trx, caseId))!);
    const m = await load();
    const checks = matchTwoWay(m);
    assert.deepEqual(blockingFailures({ checks }), []);
    const recurring = named(checks, 'recurring_amount');
    assert.equal(rowOf(recurring, 'recurring_expense')?.locator.kind === 'row' && rowOf(recurring, 'recurring_expense')?.locator.id, expenseId);
    assert.ok(checks.every((x) => x.sources.length > 0));
    assert.equal(decide({ id: caseId, invoice: m.invoice.doc, errors: [], checks, matchType: 'two_way_recurring' }, m.policy), 'ready');

    await tenant((trx) => trx.updateTable('recurring_expense').set({ expected_amount: minor(c.amount! + 100_000n) }).where('id', '=', expenseId).execute());
    const off = matchTwoWay(await load());
    assert.deepEqual(blockingFailures({ checks: off }).map((x) => x.name), ['recurring_amount']);
    assert.equal(decide({ id: caseId, invoice: m.invoice.doc, errors: [], checks: off, matchType: 'two_way_recurring' }, m.policy), 'held');

    await assert.rejects(tenant((trx) => loadMatchInputs(trx, caseId)), /no receipt/);
    await assert.rejects(tenant((trx) => loadTwoWayInputs(trx, c.id)), /not a two-way case/);
  });
});
