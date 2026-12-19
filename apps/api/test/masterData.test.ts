// Master data endpoints (E11-T4): the person who entered a bank account can't
// confirm it; another bookkeeper, with a note, can, and the supplier's open
// case is re-matched (a case.match job); a CSV price list is imported with a
// person's column mapping, every line citing its CSV line; and can() decides
// who may read and who may change master data.
//
// pg-boss is installed on the test database and started, so confirmAccount
// and priceListChanged can send their jobs; no worker runs them. Object
// storage is a stand-in that accepts every put.

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import type { S3Client } from '@aws-sdk/client-s3';
import { sql } from 'kysely';

import { adminUrl, appUrl } from '../../../packages/db/src/client.js';
import { toJsonb } from '../../../packages/db/src/codec.js';
import type { Storage } from '../../../packages/db/src/storage/s3.js';
import { withAdmin } from '../../../packages/db/src/tx.js';
import { urlFor, validAccount } from '../../../packages/db/test/helpers.js';
import { matchCase } from '../../worker/src/ap/cases.js';
import { getBoss, installBoss, startBoss, stopBoss } from '../../worker/src/boss.js';
import { createApp } from '../src/app.js';
import { APP_URL, AUTH_URL, createApiTest, seedOrg, seedUser, send, signInWithMagicLink, SKIP_WITHOUT_DB, testConfig, totp, type ApiTest, type Jar, type OrgSeed } from './helpers.js';

// Every put succeeds with a version; nothing is read back in these tests.
const fakeStorage: Storage = { client: { send: async () => ({ VersionId: 'test-version-1' }) } as unknown as S3Client, bucket: 'test' };

const CSV = ['Šifra;Naziv;Jedinica;Cena bez PDV;PDV %', 'KAF-1;Kafa espreso 1 kg;kom;1.250,00;20', 'MLK-2;Mleko 1 l;kom;95,50;10', ''].join('\n');

describe('master data endpoints', { skip: SKIP_WITHOUT_DB }, () => {
  let api!: ApiTest;
  let a!: OrgSeed;
  let supplierId!: string;
  let accountId!: string;
  let caseId!: string;
  let proposerId!: string;
  let confirmerId!: string;
  let proposer!: Jar;
  let confirmer!: Jar;

  let n = 1;
  const ip = () => `198.51.100.${n++}`;

  const headers = () => ({ 'x-org-id': a.orgId });
  const get = (path: string, jar: Jar) => send(api.app, path, { jar, headers: headers() });
  const post = (path: string, jar: Jar, body: unknown = {}) => send(api.app, path, { method: 'POST', body, jar, headers: headers() });
  const multipart = async (path: string, jar: Jar, fields: Record<string, string>) => {
    const form = new FormData();
    form.set('file', new File([CSV], 'cenovnik-2027.csv', { type: 'text/csv' }));
    for (const [k, v] of Object.entries(fields)) form.set(k, v);
    const res = await api.app.request(new URL(path, AUTH_URL).toString(), {
      method: 'POST',
      headers: { origin: APP_URL, cookie: jar.header(), 'x-org-id': a.orgId, 'x-forwarded-for': '203.0.113.10' },
      body: form,
    });
    return res;
  };
  const jobs = async () => {
    const { rows } = await sql<{ n: number }>`select count(*)::int as n from pgboss.job where name = ${matchCase.name}`.execute(api.t.admin);
    return rows[0]?.n ?? 0;
  };
  const accountStatus = () =>
    withAdmin(api.t.admin, async (trx) => (await trx.selectFrom('supplier_bank_account').select(['status', 'verified_by']).where('id', '=', accountId).executeTakeFirstOrThrow()));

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
    const base = await createApiTest();
    // The same database and auth, with the stand-in storage.
    const { app, auth } = createApp({ config: testConfig, authDb: base.authDb, appDb: base.t.app, mailer: base.mailer, storage: fakeStorage });
    api = { ...base, app, auth };
    await installBoss(urlFor(adminUrl(), api.t.name));
    await startBoss({ connectionString: urlFor(appUrl(), api.t.name), supervise: false, schedule: false });
    await matchCase.createQueues(getBoss());

    a = await seedOrg(api.t, 'A');
    proposerId = await seedUser(api.t, 'unos@agencija.example', 'Knjigovođa Unos', a, { scope: 'org', role: 'bookkeeper' });
    confirmerId = await seedUser(api.t, 'provera@agencija.example', 'Knjigovođa Provera', a, { scope: 'org', role: 'bookkeeper' });
    ({ supplierId, accountId, caseId } = await withAdmin(api.t.admin, async (trx) => {
      for (const user of [proposerId, confirmerId]) await trx.insertInto('company_assignment').values({ org_id: a.orgId, company_id: a.companyId, user_id: user }).execute();
      const { id: supplierId } = await trx
        .insertInto('supplier')
        .values({ org_id: a.orgId, company_id: a.companyId, name: 'Pržionica Zrno d.o.o.', pib: '101234567', valid_from: '2026-01-01' })
        .returning('id')
        .executeTakeFirstOrThrow();
      const { id: accountId } = await trx
        .insertInto('supplier_bank_account')
        .values({
          org_id: a.orgId,
          supplier_id: supplierId,
          account_number: validAccount('160', '4242'),
          status: 'pending_confirmation',
          source: toJsonb({ locator: { kind: 'user', userId: proposerId, at: '2026-12-01T09:00:00.000Z' }, quote: 'Tekući račun: 160-0000000004242-xx' }),
          proposed_by: proposerId,
          valid_from: '2026-12-01',
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      const { id: caseId } = await trx
        .insertInto('ap_case')
        .values({ org_id: a.orgId, company_id: a.companyId, supplier_id: supplierId, match_type: 'three_way', state: 'held', invoice_no: 'F-2026-77' })
        .returning('id')
        .executeTakeFirstOrThrow();
      return { supplierId, accountId, caseId };
    }));
    proposer = await signInEnrolled('unos@agencija.example');
    confirmer = await signInEnrolled('provera@agencija.example');
  });
  after(async () => {
    await stopBoss();
    await api?.drop();
  });

  const path = (p: string) => p.replace('{co}', a.companyId);
  const accounts = '/api/companies/{co}/supplier-accounts';

  test('the person who entered an account cannot confirm it, and a confirmation needs a note', async () => {
    const listed = await get(path(accounts), proposer);
    assert.equal(listed.status, 200, await listed.clone().text());
    const { accounts: rows } = (await listed.json()) as { accounts: { id: string; status: string; proposedBy: string; source: { quote: string } }[] };
    const row = rows.find((r) => r.id === accountId);
    assert.equal(row?.status, 'pending_confirmation');
    assert.equal(row?.proposedBy, proposerId);
    assert.ok(row?.source.quote, 'the evidence comes with the account');

    const own = await post(path(`${accounts}/${accountId}/confirm`), proposer, { note: 'called the supplier' });
    assert.equal(own.status, 400, await own.clone().text());
    assert.match(((await own.json()) as { message: string }).message, /different person/);

    const noNote = await post(path(`${accounts}/${accountId}/confirm`), confirmer, { note: '  ' });
    assert.equal(noNote.status, 400);

    assert.deepEqual(await accountStatus(), { status: 'pending_confirmation', verified_by: null });
    assert.equal(await jobs(), 0, 'nothing was re-matched');
  });

  test("another bookkeeper confirms with a note, and the supplier's open case is re-matched", async () => {
    const res = await post(path(`${accounts}/${accountId}/confirm`), confirmer, { note: 'called the supplier on the number on file' });
    assert.equal(res.status, 200, await res.clone().text());
    const body = (await res.json()) as { status: string; matchJobIds: string[] };
    assert.equal(body.status, 'confirmed');
    assert.equal(body.matchJobIds.length, 1, 'the one held case');

    assert.deepEqual(await accountStatus(), { status: 'confirmed', verified_by: confirmerId });
    assert.equal(await jobs(), 1);
    const job = await sql<{ data: { caseId: string } }>`select data from pgboss.job where id = ${body.matchJobIds[0]}`.execute(api.t.admin);
    assert.equal(job.rows[0]?.data.caseId, caseId);
    const events = await withAdmin(api.t.admin, (trx) => trx.selectFrom('domain_event').select('type').where('entity_id', '=', supplierId).execute());
    assert.ok(events.some((e) => e.type === 'supplier_account.confirmed'));

    // A decided account can't be confirmed again.
    assert.equal((await post(path(`${accounts}/${accountId}/confirm`), confirmer, { note: 'again' })).status, 400);
  });

  test('a CSV price list is imported with a column mapping; every line cites its CSV line', async () => {
    const base = path('/api/companies/{co}/price-lists');
    const preview = await multipart(`${base}/csv/preview`, confirmer, {});
    assert.equal(preview.status, 200, await preview.clone().text());
    assert.deepEqual(((await preview.json()) as { header: string[] }).header, ['Šifra', 'Naziv', 'Jedinica', 'Cena bez PDV', 'PDV %']);

    const columns = JSON.stringify({ supplierCode: 'Šifra', unitPrice: 'Cena bez PDV', vatRate: 'PDV %' });
    const mapped = await multipart(`${base}/csv/preview`, confirmer, { columns });
    const { lines: previewLines } = (await mapped.json()) as { lines: { supplierCode: string; unitPrice: string; line: number; quote: string }[] };
    assert.deepEqual(
      previewLines.map((l) => [l.supplierCode, l.unitPrice, l.line]),
      [
        ['KAF-1', '1250', 2],
        ['MLK-2', '95.5', 3],
      ]
    );

    const wrong = await multipart(`${base}/csv`, confirmer, { columns: JSON.stringify({ supplierCode: 'Kod', unitPrice: 'Cena bez PDV', vatRate: 'PDV %' }), supplierId, name: 'Cenovnik 2027', validFrom: '2027-01-01' });
    assert.equal(wrong.status, 400, 'an unknown column');

    const imported = await multipart(`${base}/csv`, confirmer, { columns, supplierId, name: 'Cenovnik 2027', validFrom: '2027-01-01' });
    assert.equal(imported.status, 201, await imported.clone().text());
    const result = (await imported.json()) as { priceListId: string; documentId: string; lines: number; matchJobIds: string[] };
    assert.equal(result.lines, 2);
    assert.equal(result.matchJobIds.length, 1, 'a new price list re-matches the open case');

    const lines = await get(`${base}/lines?supplierId=${supplierId}&date=2027-01-15`, confirmer);
    assert.equal(lines.status, 200, await lines.clone().text());
    const body = (await lines.json()) as {
      hasPriceList: boolean;
      lines: { supplierCode: string; price: string; vatRate: number; source: { documentId: string; locator: { n: number }; quote: string }; document: { kind: string } }[];
    };
    assert.equal(body.hasPriceList, true);
    assert.deepEqual(
      body.lines.map((l) => [l.supplierCode, l.price, l.vatRate, l.source.locator.n, l.source.quote, l.source.documentId, l.document.kind]),
      [
        ['KAF-1', '1250', 20, 2, 'KAF-1;Kafa espreso 1 kg;kom;1.250,00;20', result.documentId, 'price_list'],
        ['MLK-2', '95.5', 10, 3, 'MLK-2;Mleko 1 l;kom;95,50;10', result.documentId, 'price_list'],
      ]
    );
    // Not in force before the list starts.
    assert.deepEqual(((await (await get(`${base}/lines?supplierId=${supplierId}&date=2026-12-31`, confirmer)).json()) as { lines: unknown[] }).lines, []);
  });

  test('can(): a viewer reads but changes nothing, an owner confirms accounts but edits no supplier, a receiver sees nothing', async () => {
    await seedUser(api.t, 'pregled@kafe-a.example', 'Pregled', a, { scope: 'company', role: 'client_viewer' });
    await seedUser(api.t, 'vlasnik@kafe-a.example', 'Vlasnik', a, { scope: 'company', role: 'client_owner' });
    await seedUser(api.t, 'sanker@kafe-a.example', 'Šanker', a, { scope: 'location', role: 'receiver' });
    const viewer = await signInWithMagicLink(api, 'pregled@kafe-a.example', ip());
    const owner = await signInWithMagicLink(api, 'vlasnik@kafe-a.example', ip());
    const receiver = await signInWithMagicLink(api, 'sanker@kafe-a.example', ip());
    const suppliers = path('/api/companies/{co}/suppliers');
    const newSupplier = { name: 'Mlekara Sever', pib: '109876543', validFrom: '2026-12-01' };

    assert.equal((await get(suppliers, viewer)).status, 200);
    assert.equal((await post(suppliers, viewer, newSupplier)).status, 403);
    assert.equal((await post(path(`${accounts}/${accountId}/reject`), viewer, { reason: 'x' })).status, 403);
    const perms = (await (await get(path('/api/companies/{co}/master-data/permissions'), viewer)).json()) as Record<string, unknown>;
    assert.deepEqual(perms, { userId: perms.userId, supplierEdit: false, priceListEdit: false, bankAccountConfirm: false });

    assert.equal((await post(suppliers, owner, newSupplier)).status, 403, 'supplier.edit is for the agency');
    const ownerPerms = (await (await get(path('/api/companies/{co}/master-data/permissions'), owner)).json()) as Record<string, unknown>;
    assert.equal(ownerPerms.bankAccountConfirm, true);
    assert.equal(ownerPerms.priceListEdit, true);

    assert.equal((await get(suppliers, receiver)).status, 404, 'not revealed');

    const created = await post(suppliers, confirmer, newSupplier);
    assert.equal(created.status, 201, await created.clone().text());
    assert.equal((await post(suppliers, confirmer, newSupplier)).status, 409, 'the same PIB twice');

    // Another company's entity through this company's path is not found.
    const other = await seedOrg(api.t, 'B');
    assert.equal((await get(`/api/companies/${other.companyId}/suppliers`, confirmer)).status, 404);
  });
});
