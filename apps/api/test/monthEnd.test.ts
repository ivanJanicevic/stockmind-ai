// Month-end checklist and period lock on the seeded demo tenant (E11-T5):
// the checklist shows the three register invoices with no document and the
// held cases, each linked to its case; closing November locks it, so a
// change to a November case is refused by the database (payments still go
// through); reopening is for an agency admin only, with a reason, and is
// audited.

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { decide, matchInvoice } from '../../../packages/domain/src/ap.js';
import { minor } from '../../../packages/domain/src/money.js';
import { loadMatchInputs } from '../../../packages/db/src/repositories/matchInputs.js';
import { PERIOD_LOCKED } from '../../../packages/db/src/repositories/monthEnd.js';
import { withAdmin, withTenant, type Tx } from '../../../packages/db/src/tx.js';
import { seedDemo, type DemoTenant } from '../../../scripts/seed-demo.js';
import { auditActions, createApiTest, seedUser, send, signInWithMagicLink, SKIP_WITHOUT_DB, totp, type ApiTest, type Jar, type OrgSeed } from './helpers.js';

interface Entry {
  caseId: string | null;
  number: string;
  carriedOver: boolean;
  amount: string | null;
  sources: unknown[];
}
interface Item {
  kind: string;
  severity: string;
  available: boolean;
  count: number;
  entries: Entry[];
}
interface MonthEnd {
  checklist: { period: string; blockers: number; items: Item[] };
  lock: { id: string; lockedBy: { id: string }; closeReason: string | null } | null;
  history: { reopenReason: string | null }[];
  permissions: { close: boolean; reopen: boolean };
  export: { available: boolean };
}

const REGISTER_WITHOUT_DOCUMENT = ['F-MD-2026-55390', 'F-ZP-2026-01262', 'R-47/2026'];

describe('month-end checklist and period lock on the demo tenant', { skip: SKIP_WITHOUT_DB }, () => {
  let api!: ApiTest;
  let demo!: DemoTenant;
  let org!: OrgSeed;
  let bookkeeperId!: string;
  let adminId!: string;
  let bookkeeper!: Jar;
  let admin!: Jar;
  const held: string[] = []; // the demo cases decide() holds
  const ready: string[] = [];

  let n = 1;
  const ip = () => `198.51.100.${n++}`;
  const tenant = <T>(fn: (trx: Tx) => Promise<T>) => withTenant(api.t.app, demo.orgId, fn);
  const base = () => `/api/companies/${demo.companyId}/month-end`;
  const get = (path: string, jar: Jar) => send(api.app, path, { jar, headers: { 'x-org-id': demo.orgId } });
  const post = (path: string, jar: Jar, body: unknown = {}) => send(api.app, path, { method: 'POST', body, jar, headers: { 'x-org-id': demo.orgId } });
  const monthEnd = async (period: string, jar: Jar): Promise<MonthEnd> => {
    const res = await get(`${base()}/${period}?asOf=2026-12-31`, jar);
    assert.equal(res.status, 200, await res.clone().text());
    return (await res.json()) as MonthEnd;
  };
  const item = (m: MonthEnd, kind: string) => m.checklist.items.find((i) => i.kind === kind)!;
  const setState = (caseId: string, state: 'held' | 'closed' | 'in_payment_batch' | 'ready') => tenant((trx) => trx.updateTable('ap_case').set({ state }).where('id', '=', caseId).execute());
  const isLocked = (error: unknown) => (error as { code?: unknown }).code === PERIOD_LOCKED;

  async function signInEnrolled(email: string): Promise<Jar> {
    const jar = await signInWithMagicLink(api, email, ip());
    const enabled = await send(api.app, '/api/auth/two-factor/enable', { method: 'POST', body: {}, jar, ip: ip() });
    assert.equal(enabled.status, 200, await enabled.clone().text());
    const { totpURI } = (await enabled.json()) as { totpURI: string };
    const verified = await send(api.app, '/api/auth/two-factor/verify-totp', { method: 'POST', body: { code: totp(totpURI) }, jar, ip: ip() });
    assert.equal(verified.status, 200, await verified.clone().text());
    return jar;
  }

  before(async () => {
    if (SKIP_WITHOUT_DB) return;
    api = await createApiTest();
    demo = await seedDemo(api.t.app, api.t.admin);
    org = { orgId: demo.orgId, companyId: demo.companyId, locationId: demo.locationId };
    // The demo cases wait in matching: decide them as case.decide would.
    await tenant(async (trx) => {
      for (const caseId of demo.caseIds.values()) {
        const m = (await loadMatchInputs(trx, caseId))!;
        const checks = matchInvoice(m);
        const decision = decide({ id: caseId, invoice: m.invoice.doc, note: m.receipt.doc, errors: [], checks }, m.policy);
        const state = decision === 'approved' ? 'needs_approval' : decision;
        await trx.updateTable('ap_case').set({ state }).where('id', '=', caseId).execute();
        if (state === 'held') held.push(caseId);
        if (state === 'ready') ready.push(caseId);
      }
    });
    bookkeeperId = await seedUser(api.t, 'knjigovodja@demo.example', 'Knjigovođa', org, { scope: 'org', role: 'bookkeeper' });
    await withAdmin(api.t.admin, (trx) => trx.insertInto('company_assignment').values({ org_id: demo.orgId, company_id: demo.companyId, user_id: bookkeeperId }).execute());
    adminId = await seedUser(api.t, 'admin@demo.example', 'Admin agencije', org, { scope: 'org', role: 'agency_admin' });
    bookkeeper = await signInEnrolled('knjigovodja@demo.example');
    admin = await signInEnrolled('admin@demo.example');
  });
  after(async () => {
    await api?.drop();
  });

  test('the checklist shows the three register invoices with no document and the held cases, linked to their cases', async () => {
    assert.ok(held.length > 0, 'the demo has held cases');
    assert.ok(ready.length > 0, 'and ready ones');

    // December lists its own two register invoices and, carried over from
    // November (still open), R-47 and the November holds.
    const dec = await monthEnd('2026-12', bookkeeper);
    const missing = item(dec, 'missing_invoice');
    assert.deepEqual(missing.entries.map((e) => e.number).sort(), REGISTER_WITHOUT_DOCUMENT);
    assert.equal(missing.severity, 'blocker');
    assert.ok(missing.entries.every((e) => e.sources.length > 0 && e.amount !== null));
    assert.deepEqual(
      missing.entries.filter((e) => e.carriedOver).map((e) => e.number),
      ['R-47/2026']
    );
    const holds = item(dec, 'held');
    assert.deepEqual(holds.entries.map((e) => e.caseId).sort(), [...held].sort());
    assert.ok(holds.entries.every((e) => e.carriedOver));
    assert.ok(dec.checklist.blockers >= REGISTER_WITHOUT_DOCUMENT.length + held.length);
    assert.equal(item(dec, 'sef_without_action').available, false);
    assert.equal(dec.export.available, false);
    assert.deepEqual(dec.permissions, { close: true, reopen: false });

    // November: its own documents only.
    const nov = await monthEnd('2026-11', bookkeeper);
    assert.deepEqual(item(nov, 'missing_invoice').entries.map((e) => e.number), ['R-47/2026']);
    assert.deepEqual(item(nov, 'held').entries.map((e) => e.caseId).sort(), [...held].sort());
    assert.ok(item(nov, 'held').entries.every((e) => !e.carriedOver));
    assert.equal(nov.lock, null);
    assert.deepEqual((await monthEnd('2026-11', admin)).permissions, { close: true, reopen: true });

    assert.equal((await get(`${base()}/2026-13`, bookkeeper)).status, 400);
  });

  test('closing November: blockers need a reason; the close is recorded and audited; it cannot close twice', async () => {
    const future = await post(`${base()}/2099-01/close`, bookkeeper, { reason: 'early' });
    assert.equal(future.status, 409);
    assert.equal(((await future.json()) as { error: string }).error, 'period_not_ended');

    const noReason = await post(`${base()}/2026-11/close`, bookkeeper);
    assert.equal(noReason.status, 409);
    assert.equal(((await noReason.json()) as { error: string }).error, 'reason_required');

    const closed = await post(`${base()}/2026-11/close`, bookkeeper, { reason: 'Holds go on in December; R-47 asked from the bakery' });
    assert.equal(closed.status, 201, await closed.clone().text());
    const body = (await closed.json()) as Pick<MonthEnd, 'lock'>;
    assert.equal(body.lock?.lockedBy.id, bookkeeperId);
    assert.equal(body.lock?.closeReason, 'Holds go on in December; R-47 asked from the bakery');
    assert.ok((await auditActions(api.t, bookkeeperId)).some((a) => a.action === 'period.close' && a.org_id === demo.orgId));

    const again = await post(`${base()}/2026-11/close`, bookkeeper, { reason: 'again' });
    assert.equal(again.status, 409);
    assert.equal(((await again.json()) as { error: string }).error, 'already_closed');

    // A closed month no longer carries over into December.
    const dec = await monthEnd('2026-12', bookkeeper);
    assert.deepEqual(item(dec, 'missing_invoice').entries.map((e) => e.number).sort(), ['F-MD-2026-55390', 'F-ZP-2026-01262']);
    assert.equal(item(dec, 'held').count, 0);
  });

  test('in the closed month a case change and an approval are refused by the database; a payment goes through', async () => {
    await assert.rejects(setState(held[0]!, 'closed'), isLocked);
    await assert.rejects(
      tenant((trx) => trx.insertInto('approval').values({ org_id: demo.orgId, case_id: held[0]!, case_version: 1, decision: 'approved', user_id: demo.ownerId, amount: minor(100n) }).execute()),
      isLocked
    );
    const state = await tenant((trx) => trx.selectFrom('ap_case').select('state').where('id', '=', held[0]!).executeTakeFirstOrThrow());
    assert.equal(state.state, 'held');

    // Paying a booked invoice doesn't change the month's books.
    await setState(ready[0]!, 'in_payment_batch');
    await setState(ready[0]!, 'ready');
  });

  test('only an agency admin reopens, with a reason; the reopen is audited and the month opens again', async () => {
    const byBookkeeper = await post(`${base()}/2026-11/reopen`, bookkeeper, { reason: 'a late credit note' });
    assert.equal(byBookkeeper.status, 403);

    const noReason = await post(`${base()}/2026-11/reopen`, admin, { reason: ' ' });
    assert.equal(noReason.status, 400);
    assert.equal(((await noReason.json()) as { error: string }).error, 'reason_required');

    const reopened = await post(`${base()}/2026-11/reopen`, admin, { reason: 'Credit note from Mlečni Dvor for November' });
    assert.equal(reopened.status, 200, await reopened.clone().text());
    const body = (await reopened.json()) as Pick<MonthEnd, 'lock' | 'history'>;
    assert.equal(body.lock, null);
    assert.deepEqual(
      body.history.map((h) => h.reopenReason),
      ['Credit note from Mlečni Dvor for November']
    );
    const audited = await withAdmin(api.t.admin, (trx) =>
      trx.selectFrom('audit_log').select(['action', 'after']).where('actor_user_id', '=', adminId).where('action', '=', 'period.reopen').executeTakeFirst()
    );
    assert.equal((audited?.after as { reason?: string } | null)?.reason, 'Credit note from Mlečni Dvor for November');

    assert.equal((await post(`${base()}/2026-11/reopen`, admin, { reason: 'again' })).status, 409, 'not closed any more');

    // Open again: the change goes through.
    await setState(held[0]!, 'closed');
    await setState(held[0]!, 'held');
  });
});
