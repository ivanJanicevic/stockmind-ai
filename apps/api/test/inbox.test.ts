// GET /api/inbox (E11-T2) on the seeded demo tenant. The seed's 7 cases wait
// in matching; the worker matches and decides them (the pinned map of
// apps/worker/test/pipeline.test.ts: one ready, one needs_approval, five
// held), then the pool stops and the test reads the inbox as the owner, a
// bookkeeper assigned to the demo company, one assigned to another company,
// and the receiver. Needs Postgres (SKIP_WITHOUT_DB).

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { adminUrl } from '../../../packages/db/src/client.js';
import { withAdmin, withTenant, type Tx } from '../../../packages/db/src/tx.js';
import { urlFor } from '../../../packages/db/test/helpers.js';
import { seedDemo, type DemoTenant } from '../../../scripts/seed-demo.js';
import { matchCase, newMatchRun } from '../../worker/src/ap/cases.js';
import { startBoss, stopBoss } from '../../worker/src/boss.js';
import { JOBS, startWorker } from '../../worker/src/index.js';
import { createBossDatabase, waitFor, type BossDatabase } from '../../worker/test/helpers.js';
import { createApp } from '../src/app.js';
import { createAuthDb, type AuthDb } from '../src/authDb.js';
import type { InboxResponse } from '../src/routes/inbox.js';
import { RecordingMailer, send, signInWithMagicLink, SKIP_WITHOUT_DB, testConfig, totp, type ApiTest, type Jar } from './helpers.js';

const PINNED: Record<string, string> = {
  'F-ZP-2026-01184': 'needs_approval',
  'F-MD-2026-55271': 'held',
  'F-OPT-2026-0931': 'held',
  'F-ZP-2026-01197': 'held',
  'F-MD-2026-55302': 'ready',
  'F-OPT-2026-0988': 'held',
  'F-HS-2026-0412': 'held',
};
const DECIDED = ['held', 'needs_approval', 'ready', 'approved'];

describe('GET /api/inbox on the demo tenant', { skip: SKIP_WITHOUT_DB, timeout: 300_000 }, () => {
  let t!: BossDatabase;
  let authDb!: AuthDb;
  let api!: ApiTest;
  let demo!: DemoTenant;
  let otherCompanyId!: string;
  let owner!: Jar;

  let n = 1;
  const ip = () => `198.51.100.${n++}`;

  const inbox = async (jar: Jar, query = '', orgId = demo.orgId): Promise<InboxResponse> => {
    const res = await send(api.app, `/api/inbox${query ? `?${query}` : ''}`, { jar, headers: { 'x-org-id': orgId } });
    assert.equal(res.status, 200, await res.clone().text());
    return (await res.json()) as InboxResponse;
  };

  async function signInEnrolled(email: string): Promise<Jar> {
    const jar = await signInWithMagicLink(api, email, ip());
    const enabled = await send(api.app, '/api/auth/two-factor/enable', { method: 'POST', body: {}, jar, ip: ip() });
    assert.equal(enabled.status, 200, await enabled.clone().text());
    const { totpURI } = (await enabled.json()) as { totpURI: string };
    const verified = await send(api.app, '/api/auth/two-factor/verify-totp', { method: 'POST', body: { code: totp(totpURI) }, jar, ip: ip() });
    assert.equal(verified.status, 200, await verified.clone().text());
    return jar;
  }

  // A bookkeeper in the demo org, assigned to one company.
  const bookkeeper = (email: string, companyId: string) =>
    withAdmin(t.admin, async (trx) => {
      const { id } = await trx.insertInto('app_user').values({ email, display_name: email }).returning('id').executeTakeFirstOrThrow();
      await trx.insertInto('org_membership').values({ org_id: demo.orgId, user_id: id, role: 'bookkeeper' }).execute();
      await trx.insertInto('company_assignment').values({ org_id: demo.orgId, company_id: companyId, user_id: id }).execute();
    });

  before(async () => {
    if (SKIP_WITHOUT_DB) return;
    t = await createBossDatabase();
    demo = await seedDemo(t.app, t.admin);
    await startBoss({ connectionString: t.appUrl, schedule: false });
    try {
      await startWorker(t.app, JOBS, { pollingIntervalSeconds: 0.5 });
      const tenant = <T>(fn: (trx: Tx) => Promise<T>) => withTenant(t.app, demo.orgId, fn);
      await tenant(async (trx) => {
        for (const id of demo.caseIds.values()) await matchCase.send(trx, newMatchRun(demo.orgId, id, 1));
      });
      await waitFor('every case to be decided', async () =>
        (await tenant((trx) => trx.selectFrom('ap_case').select('state').execute())).every((c) => DECIDED.includes(c.state))
      );
    } finally {
      await stopBoss(); // the hold writers fail closed without a provider; nothing else runs
    }

    authDb = createAuthDb(urlFor(adminUrl(), t.name), { max: 4, options: '-c role=stockmind_auth' });
    const mailer = new RecordingMailer();
    const { app, auth } = createApp({ config: testConfig, authDb, appDb: t.app, mailer });
    api = { t, authDb, app, auth, mailer, drop: async () => {} };

    otherCompanyId = await withAdmin(t.admin, async (trx) => {
      const { id } = await trx.insertInto('company').values({ org_id: demo.orgId, name: 'Bar Sunce d.o.o. (izmišljeno)', pib: '100000029', vat_payer: true }).returning('id').executeTakeFirstOrThrow();
      return id;
    });
    owner = await signInWithMagicLink(api, 'vlasnik@plavasolja.example', ip());
  });
  after(async () => {
    await authDb?.destroy();
    await t?.drop();
  });

  test('the owner sees the 7 cases with their decided states, counts per state and the held reasons with sources', async () => {
    const r = await inbox(owner);
    assert.equal(r.total, 7);
    assert.equal(r.rows.length, 7);
    assert.deepEqual(Object.fromEntries(r.rows.map((x) => [x.invoiceNo, x.state])), PINNED);
    assert.equal(r.counts.held, 5);
    assert.equal(r.counts.needs_approval, 1);
    assert.equal(r.counts.ready, 1);
    assert.equal(r.counts.matching, 0);
    for (const row of r.rows) {
      assert.equal(row.companyId, demo.companyId);
      assert.ok(row.companyName);
      assert.ok(row.supplierName, `${row.invoiceNo} has a supplier`);
      assert.match(row.amount ?? '', /^\d+$/, 'amount in para');
      assert.equal(row.sefDeadline, null, 'no SEF deadline before E08-T4');
      if (row.state === 'held') {
        assert.ok(row.reason, `${row.invoiceNo} has a blocking reason`);
        assert.ok(row.reason.detail);
        assert.ok(row.reason.sources.length > 0, `${row.invoiceNo}: the reason has sources`);
        assert.ok(row.reason.sources.every((s) => s.label && s.ref.locator));
        assert.ok(row.failedChecks.includes(row.reason.check));
      } else {
        assert.equal(row.reason, null, `${row.invoiceNo} is not held`);
        assert.deepEqual(row.failedChecks, []);
      }
    }
    // Priority order: due date ascending, then amount (no SEF deadlines yet).
    const due = r.rows.map((x) => x.dueDate ?? '9999-12-31');
    assert.deepEqual(due, [...due].sort());
    assert.deepEqual(new Set(r.suppliers.map((s) => s.id)), new Set(r.rows.map((x) => x.supplierId)), 'the supplier filter lists the cases’ suppliers');
  });

  test('filters by state, company, supplier, amount and issue date; sorts and pages', async () => {
    const all = (await inbox(owner)).rows;

    const held = await inbox(owner, 'state=held');
    assert.equal(held.total, 5);
    assert.ok(held.rows.every((x) => x.state === 'held'));
    assert.equal(held.counts.ready, 1, 'counts ignore the state filter');
    assert.equal((await inbox(owner, 'state=held,ready')).total, 6);
    assert.equal((await inbox(owner, 'state=held&state=needs_approval')).total, 6);

    assert.equal((await inbox(owner, `company=${demo.companyId}`)).total, 7);
    assert.equal((await inbox(owner, `company=${otherCompanyId}`)).total, 0, 'a company the owner may not view');

    const md = all.find((x) => x.invoiceNo === 'F-MD-2026-55271')!;
    const bySupplier = await inbox(owner, `supplier=${md.supplierId}`);
    assert.deepEqual(bySupplier.rows.map((x) => x.invoiceNo).sort(), all.filter((x) => x.supplierId === md.supplierId).map((x) => x.invoiceNo).sort());
    assert.deepEqual(bySupplier.rows.map((x) => x.invoiceNo).sort(), ['F-MD-2026-55271', 'F-MD-2026-55302']);

    const big = all.find((x) => x.invoiceNo === 'F-ZP-2026-01184')!;
    const above = await inbox(owner, `amountMin=${big.amount}`);
    assert.ok(above.rows.every((x) => BigInt(x.amount!) >= BigInt(big.amount!)));
    assert.ok(above.rows.some((x) => x.id === big.id));
    const below = await inbox(owner, `amountMax=${BigInt(big.amount!) - 1n}`);
    assert.ok(!below.rows.some((x) => x.id === big.id));
    assert.equal(above.total + below.total, 7);

    const day = md.issueDate!;
    const sameDay = await inbox(owner, `issuedFrom=${day}&issuedTo=${day}`);
    assert.ok(sameDay.total >= 1);
    assert.ok(sameDay.rows.every((x) => x.issueDate === day));
    assert.equal(sameDay.total, all.filter((x) => x.issueDate === day).length);

    const byAmount = (await inbox(owner, 'sort=amount&dir=desc')).rows.map((x) => BigInt(x.amount!));
    assert.deepEqual(byAmount, [...byAmount].sort((a, b) => (a > b ? -1 : a < b ? 1 : 0)));

    const page1 = await inbox(owner, 'pageSize=3');
    const page3 = await inbox(owner, 'pageSize=3&page=3');
    assert.equal(page1.rows.length, 3);
    assert.equal(page3.rows.length, 1);
    assert.equal(page3.total, 7);
    assert.deepEqual(page1.rows.map((x) => x.id), all.slice(0, 3).map((x) => x.id));

    for (const bad of ['state=nope', 'company=x', 'amountMin=-1', 'amountMax=12,50', 'issuedFrom=2026-13-45', 'sort=name', 'pageSize=500', 'page=0']) {
      const res = await send(api.app, `/api/inbox?${bad}`, { jar: owner, headers: { 'x-org-id': demo.orgId } });
      assert.equal(res.status, 400, bad);
    }
  });

  test('a bookkeeper sees the cases of assigned companies only; a receiver sees none', async () => {
    await bookkeeper('knjigovodja@agencija.example', demo.companyId);
    await bookkeeper('drugi@agencija.example', otherCompanyId);

    const assigned = await signInEnrolled('knjigovodja@agencija.example');
    assert.equal((await inbox(assigned)).total, 7);

    const unassigned = await signInEnrolled('drugi@agencija.example');
    const none = await inbox(unassigned);
    assert.equal(none.total, 0);
    assert.deepEqual(none.rows, []);
    assert.deepEqual(none.suppliers, []);
    assert.equal(none.counts.held, 0);
    assert.equal((await inbox(unassigned, `company=${demo.companyId}`)).total, 0, 'naming the company does not help');

    const receiver = await signInWithMagicLink(api, 'sank@plavasolja.example', ip());
    assert.equal((await inbox(receiver)).total, 0);

    // No X-Org-Id: refused; another org: refused.
    assert.equal((await send(api.app, '/api/inbox', { jar: owner })).status, 400);
    assert.equal((await send(api.app, '/api/inbox', { jar: owner, headers: { 'x-org-id': '00000000-0000-4000-8000-0000000000ff' } })).status, 403);
  });
});
