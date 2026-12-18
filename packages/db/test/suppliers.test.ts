// Acceptance for E07-T2: suppliers and their bank accounts. A new account is
// only ever pending until a person confirms it; an invoice naming an account
// that isn't confirmed holds on bank_account; a rejected account stays held;
// an account failing mod 97 is refused; every change writes audit rows. The
// re-match on confirmation runs in apps/worker/test/suppliers.test.ts.

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { matchInvoice, type Check } from '../../domain/src/ap.js';
import type { SourceRef } from '../../domain/src/sources.js';
import { normalizeAccount } from '../../domain/src/validation.js';
import { seedDemo, type DemoTenant } from '../../../scripts/seed-demo.js';
import { auditTrail } from '../src/audit.js';
import {
  accountSeenOnInvoice,
  confirmSupplierAccount,
  createSupplier,
  listSupplierAccounts,
  listSuppliers,
  loadMatchInputs,
  proposeSupplierAccount,
  rejectSupplierAccount,
  updateSupplier,
} from '../src/repositories/index.js';
import { withAdmin, withTenant, type Tx } from '../src/tx.js';
import { createTestDatabase, SKIP_WITHOUT_DB, validAccount, type TestDatabase } from './helpers.js';

// The same account with wrong control digits.
const invalidAccount = (account: string) => {
  const control = Number(account.slice(-2));
  return `${account.slice(0, -2)}${String((control + 1) % 100).padStart(2, '0')}`;
};

const bankCheck = (checks: Check[]) => checks.find((x) => x.name === 'bank_account')!;

describe('suppliers and bank accounts on the seeded demo tenant', { skip: SKIP_WITHOUT_DB }, () => {
  let t: TestDatabase;
  let demo: DemoTenant;
  let bookkeeperId: string;
  const tenant = <T>(fn: (trx: Tx) => Promise<T>) => withTenant(t.app, demo.orgId, fn);
  const inputOf = (ref: string) => tenant(async (trx) => (await loadMatchInputs(trx, demo.caseIds.get(ref)!))!);
  const supplierOf = (ref: string) =>
    tenant(async (trx) => (await trx.selectFrom('ap_case').select('supplier_id').where('id', '=', demo.caseIds.get(ref)!).executeTakeFirstOrThrow()).supplier_id!);
  const userSource = (userId: string): SourceRef => ({ locator: { kind: 'user', userId, at: '2026-12-18T09:00:00Z' } });

  before(async () => {
    t = await createTestDatabase();
    demo = await seedDemo(t.app, t.admin);
    bookkeeperId = await withAdmin(t.admin, async (trx) => {
      const u = await trx.insertInto('app_user').values({ email: 'knjigovodja@plavasolja.example', display_name: 'Knjigovođa (demo)' }).returning('id').executeTakeFirstOrThrow();
      return u.id;
    });
    await tenant((trx) => trx.insertInto('org_membership').values({ org_id: demo.orgId, user_id: bookkeeperId, role: 'bookkeeper' }).execute());
  });
  after(() => t?.drop());

  test('a supplier is created, edited and listed, each change in the audit log', async () => {
    const actor = { userId: bookkeeperId };
    const created = await tenant((trx) => createSupplier(trx, actor, { companyId: demo.companyId, name: 'Pekara Kifla (izmišljeno)', pib: '100000999', emails: ['racuni@kifla.example'], validFrom: '2026-12-01' }));
    const updated = await tenant((trx) => updateSupplier(trx, actor, created.id, { phone: '011/000-0999' }));
    assert.equal(updated.version, 2);
    assert.equal(updated.phone, '011/000-0999');
    await assert.rejects(
      tenant((trx) => createSupplier(trx, actor, { companyId: demo.companyId, name: 'Duplikat', pib: '100000999', validFrom: '2026-12-01' })),
      'the same PIB twice in one company'
    );
    const listed = await tenant((trx) => listSuppliers(trx, demo.companyId));
    assert.ok(listed.some((s) => s.id === created.id));
    const trail = await tenant((trx) => auditTrail(trx, { entity: 'supplier', id: created.id }));
    assert.deepEqual(
      trail.map((a) => [a.action, a.actor_user_id]),
      [
        ['supplier.create', bookkeeperId],
        ['supplier.update', bookkeeperId],
      ]
    );
  });

  test('an account that fails mod 97 is refused and never stored', async () => {
    const supplierId = await supplierOf('08');
    const bad = invalidAccount(validAccount('160', '777'));
    for (const account of [bad, '160-123', 'not an account']) {
      await assert.rejects(tenant((trx) => proposeSupplierAccount(trx, { userId: bookkeeperId }, { supplierId, account, validFrom: '2026-12-01', source: userSource(bookkeeperId) })), /mod 97/);
    }
    const accounts = await tenant((trx) => listSupplierAccounts(trx, supplierId));
    assert.deepEqual(
      accounts.map((a) => a.status),
      ['confirmed']
    );
  });

  test('the confirmer rule: a person with the role, not the one who entered it, with a note', async () => {
    const supplierId = await supplierOf('04');
    const account = validAccount('265', '1100');
    const pending = await tenant((trx) => proposeSupplierAccount(trx, { userId: bookkeeperId }, { supplierId, account, bankName: 'Banka (izmišljeno)', validFrom: '2026-12-01', source: userSource(bookkeeperId) }));
    assert.equal(pending.status, 'pending_confirmation');
    assert.equal(pending.proposed_by, bookkeeperId);

    await assert.rejects(tenant((trx) => confirmSupplierAccount(trx, { userId: bookkeeperId }, pending.id, 'called the supplier')), /different person/);
    await assert.rejects(tenant((trx) => confirmSupplierAccount(trx, { userId: demo.receiverId }, pending.id, 'called the supplier')), /may not confirm/);
    await assert.rejects(tenant((trx) => confirmSupplierAccount(trx, { userId: demo.ownerId }, pending.id, '  ')), /note/);
    // Four eyes holds in the database too.
    await assert.rejects(tenant((trx) => trx.updateTable('supplier_bank_account').set({ status: 'confirmed', verified_by: bookkeeperId, verified_at: new Date() }).where('id', '=', pending.id).execute()));

    const confirmed = await tenant((trx) => confirmSupplierAccount(trx, { userId: demo.ownerId }, pending.id, 'called the supplier on the number on file'));
    assert.equal(confirmed.status, 'confirmed');
    assert.equal(confirmed.verified_by, demo.ownerId);
    assert.ok(confirmed.verified_at);
    assert.equal(confirmed.verification_note, 'called the supplier on the number on file');
    assert.equal(confirmed.version, 2);
    await assert.rejects(tenant((trx) => confirmSupplierAccount(trx, { userId: demo.ownerId }, pending.id, 'again')), /only a pending account/);

    const trail = await tenant((trx) => auditTrail(trx, { entity: 'supplier_bank_account', id: pending.id }));
    assert.deepEqual(
      trail.map((a) => [a.action, a.actor_user_id]),
      [
        ['supplier_account.propose', bookkeeperId],
        ['supplier_account.confirm', demo.ownerId],
      ]
    );

    // Several confirmed accounts: the invoices printing the original one still pass.
    for (const ref of ['04', '07']) assert.ok(bankCheck(matchInvoice(await inputOf(ref))).ok, `case ${ref}`);
  });

  test('an invoice with an account that is not confirmed holds; a rejected account stays held', async () => {
    const supplierId = await supplierOf('06');
    const before = await inputOf('06');
    assert.ok(bankCheck(matchInvoice(before)).ok);
    // The account on file becomes an older one: the invoice's account is new to us.
    await tenant((trx) => trx.updateTable('supplier_bank_account').set({ account_number: validAccount('160', '4242') }).where('supplier_id', '=', supplierId).execute());
    const changed = await inputOf('06');
    assert.equal(bankCheck(matchInvoice(changed)).ok, false);

    const seen = (await tenant((trx) => accountSeenOnInvoice(trx, supplierId, changed)))!;
    assert.equal(seen.status, 'pending_confirmation');
    assert.equal(seen.account_number, normalizeAccount(before.invoice.doc.supplierAccount.value));
    assert.equal(seen.proposed_by, null);
    assert.equal(seen.source?.documentId, changed.invoice.ref.documentId);
    assert.equal(seen.source?.quote, changed.invoice.doc.supplierAccount.quote);
    assert.equal((await tenant((trx) => accountSeenOnInvoice(trx, supplierId, changed)))!.id, seen.id, 'seeing it again changes nothing');
    assert.equal(bankCheck(matchInvoice(await inputOf('06'))).ok, false, 'pending holds');

    await assert.rejects(tenant((trx) => rejectSupplierAccount(trx, { userId: demo.ownerId }, seen.id, '')), /reason/);
    const rejected = await tenant((trx) => rejectSupplierAccount(trx, { userId: demo.ownerId }, seen.id, 'the supplier says this is not their account'));
    assert.equal(rejected.status, 'rejected');
    assert.equal(bankCheck(matchInvoice(await inputOf('06'))).ok, false, 'rejected holds');
    await assert.rejects(tenant((trx) => confirmSupplierAccount(trx, { userId: bookkeeperId }, seen.id, 'called them')), /only a pending account/);
    assert.equal((await tenant((trx) => accountSeenOnInvoice(trx, supplierId, changed)))!.status, 'rejected', 'seeing it again never reopens it');

    const trail = await tenant((trx) => auditTrail(trx, { entity: 'supplier_bank_account', id: seen.id }));
    assert.deepEqual(
      trail.map((a) => [a.action, a.actor_kind, a.actor_ref ?? a.actor_user_id]),
      [
        ['supplier_account.propose', 'job', 'case.match'],
        ['supplier_account.reject', 'user', demo.ownerId],
      ]
    );
  });
});
