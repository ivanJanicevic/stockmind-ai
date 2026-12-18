// E07-T2 acceptance in the pipeline: an invoice printing an account the
// supplier doesn't have confirmed is held on bank_account and the account is
// recorded as pending, citing the invoice; when a person confirms it,
// supplierAccountConfirmed re-matches the held case and it passes.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { InvoiceDoc } from '../../../packages/domain/src/documents.js';
import { normalizeAccount } from '../../../packages/domain/src/validation.js';
import { withTenant, type Tx } from '../../../packages/db/src/tx.js';
import { seedDemo } from '../../../scripts/seed-demo.js';
import { matchCase, newMatchRun } from '../src/ap/cases.js';
import { startBoss, stopBoss } from '../src/boss.js';
import { JOBS, startWorker } from '../src/index.js';
import { confirmAccount } from '../src/suppliers.js';
import { createBossDatabase, SKIP_WITHOUT_DB, validAccount, waitFor } from './helpers.js';

test('confirming a pending account re-matches the case held on it', { skip: SKIP_WITHOUT_DB, timeout: 120_000 }, async () => {
  const t = await createBossDatabase();
  try {
    const demo = await seedDemo(t.app, t.admin); // with readings: the cases wait in matching
    const tenant = <T>(fn: (trx: Tx) => Promise<T>) => withTenant(t.app, demo.orgId, fn);
    const caseId = demo.caseIds.get('06')!; // F-MD-2026-55302, ready in the decision table
    const c = await tenant((trx) => trx.selectFrom('ap_case').select(['supplier_id', 'version', 'invoice_document_id']).where('id', '=', caseId).executeTakeFirstOrThrow());
    const supplierId = c.supplier_id!;
    const state = () => tenant(async (trx) => (await trx.selectFrom('ap_case').select('state').where('id', '=', caseId).executeTakeFirstOrThrow()).state);

    // The account on file becomes an older one: the invoice's account is new to us.
    await tenant((trx) => trx.updateTable('supplier_bank_account').set({ account_number: validAccount('160', '4242') }).where('supplier_id', '=', supplierId).execute());

    await startBoss({ connectionString: t.appUrl, schedule: false });
    await startWorker(t.app, JOBS, { pollingIntervalSeconds: 0.5 });
    await tenant((trx) => matchCase.send(trx, newMatchRun(demo.orgId, caseId, c.version)));
    await waitFor('the case to be decided', async () => (await state()) !== 'matching');
    assert.equal(await state(), 'held');
    const held = await tenant((trx) => trx.selectFrom('decision_log').select('reasons').where('case_id', '=', caseId).executeTakeFirstOrThrow());
    assert.ok(held.reasons.some((r) => r.startsWith('bank_account:')));

    // The match job recorded the invoice's account as pending, citing the invoice.
    const pending = await tenant((trx) => trx.selectFrom('supplier_bank_account').selectAll().where('supplier_id', '=', supplierId).where('status', '=', 'pending_confirmation').execute());
    assert.equal(pending.length, 1);
    const account = pending[0]!;
    assert.equal(account.source?.documentId, c.invoice_document_id);
    const invoice = await tenant((trx) =>
      trx.selectFrom('extraction').select('payload').where('document_id', '=', c.invoice_document_id!).where('payload_kind', '=', 'invoice').executeTakeFirstOrThrow()
    );
    assert.equal(account.account_number, normalizeAccount((invoice.payload as InvoiceDoc).supplierAccount.value));

    // The owner confirms it after calling the supplier: the open cases re-match.
    const ids = await tenant((trx) => confirmAccount(trx, { orgId: demo.orgId, accountId: account.id, userId: demo.ownerId, note: 'called the supplier on the number on file' }));
    assert.equal(ids.length, 2); // the supplier's open cases, 03 and 06
    await waitFor('the case to be decided again', async () => (await state()) === 'ready');

    const decisions = await tenant((trx) => trx.selectFrom('decision_log').select('decision').where('case_id', '=', caseId).orderBy('decided_at').execute());
    assert.deepEqual(
      decisions.map((d) => d.decision),
      ['held', 'ready']
    );
    const events = await tenant((trx) => trx.selectFrom('domain_event').select('type').where('entity_type', '=', 'supplier').where('entity_id', '=', supplierId).orderBy('occurred_at').execute());
    assert.deepEqual(
      events.map((e) => e.type),
      ['supplier_account.proposed', 'supplier_account.confirmed']
    );
  } finally {
    await stopBoss();
    await t.drop();
  }
});
