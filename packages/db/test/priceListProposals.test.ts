// E07-T6 against the database: a price-list reading is stored as a proposal
// and applies nothing; only a person's confirmation creates the price list,
// from verified rows only, each line citing the document line its price was
// quoted from.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, before, describe, test } from 'node:test';

import { checkPriceList, parsePriceList } from '../../domain/src/documents.js';
import type { SourceRef } from '../../domain/src/sources.js';
import { insertDocument, insertDocumentText } from '../src/import/documents.js';
import {
  confirmPriceListProposal,
  loadPriceListText,
  recordPriceListProposal,
  rejectPriceListProposal,
  type OrgFixture,
} from '../src/repositories/index.js';
import { withTenant, type Tx } from '../src/tx.js';
import { createTestDatabase, seedTwoOrgs, SKIP_WITHOUT_DB, type TestDatabase } from './helpers.js';

const TEXT = `Mlekara Test d.o.o.
CENOVNIK br. C-2027-1
Važi od 01.01.2027
Šifra Naziv JM Cena bez PDV PDV
ML-28-1 Trajno mleko 2,8% 1 l kom 98,00 20%
ML-JG-180 Jogurt 1,5% 180 g kom 1.250,50 20%
ML-PV-400 Pavlaka 20% 400 g kom 12,345 10% od 01.02.2027
ML-KR-1 Kiselo mleko 1 l kom 110,00 20%`;

const FROM = { value: '2027-01-01', quote: 'Važi od 01.01.2027' };
const row = (quote: string, code: string, name: string, price: number, vatRate: number, validFrom = FROM) => ({
  code: { value: code, quote },
  name: { value: name, quote },
  unit: { value: 'kom', quote },
  price: { value: price, quote },
  vatRate: { value: vatRate, quote },
  validFrom,
});
const lines = TEXT.split('\n');
const ANSWER = JSON.stringify({
  rows: [
    row(lines[4]!, 'ML-28-1', 'Trajno mleko 2,8% 1 l', 98, 20),
    row(lines[5]!, 'ML-JG-180', 'Jogurt 1,5% 180 g', 1250.5, 20),
    row(lines[6]!, 'ML-PV-400', 'Pavlaka 20% 400 g', 12.345, 10, { value: '2027-02-01', quote: lines[6]! }),
    row(lines[7]!, 'ML-KR-1', 'Kiselo mleko 1 l', 115, 20), // 115,00 is not printed
  ],
});

async function agentCall(trx: Tx, f: OrgFixture, documentId: string, n: number): Promise<string> {
  const hash = createHash('sha256').update(`extract_price_list ${documentId} ${n}`).digest('hex');
  const { id } = await trx
    .insertInto('agent_call')
    .values({
      org_id: f.orgId,
      company_id: f.companyId,
      task: 'extract_price_list',
      subject_type: 'document',
      subject_id: documentId,
      prompt_version: 'extract_price_list@1',
      provider: 'fake',
      model: 'fake',
      input_hash: hash,
      idempotency_key: `extract_price_list:document/${documentId}:-:${hash}`,
      status: 'reserved',
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  return id;
}

describe('price-list proposals', { skip: SKIP_WITHOUT_DB }, () => {
  let t: TestDatabase;
  let a: OrgFixture;
  let documentId: string;
  const tenant = <T>(fn: (trx: Tx) => Promise<T>) => withTenant(t.app, a.orgId, fn);

  // A stored price list with its text layer, read and checked, as the job's handler does.
  const propose = (n: number) =>
    tenant(async (trx) => {
      const doc = await loadPriceListText(trx, documentId);
      assert.ok(doc);
      const parsed = parsePriceList(ANSWER);
      assert.ok(parsed.ok);
      if (!parsed.ok) throw new Error(parsed.error);
      const rows = checkPriceList(parsed.value, doc.text);
      return recordPriceListProposal(trx, { documentId, supplierId: a.supplierId, agentCallId: await agentCall(trx, a, documentId, n), rows });
    });
  const priceLists = () => tenant((trx) => trx.selectFrom('price_list').selectAll().where('supplier_id', '=', a.supplierId).execute());

  before(async () => {
    t = await createTestDatabase();
    ({ a } = await seedTwoOrgs(t));
    documentId = await withTenant(t.app, a.orgId, async (trx) => {
      const id = await insertDocument(trx, { orgId: a.orgId, companyId: a.companyId }, {
        kind: 'price_list',
        channel: 'upload',
        bytes: Buffer.from(`price list ${a.orgId}`),
        mediaType: 'application/pdf',
        originalName: 'cenovnik.pdf',
        receivedBy: a.userId,
      });
      await insertDocumentText(trx, a.orgId, id, 'pdf_text', TEXT);
      return id;
    });
  });
  after(() => t?.drop());

  test('the agent reads the pdf_text layer; other documents are not read', async () => {
    assert.deepEqual(await tenant((trx) => loadPriceListText(trx, documentId)), { companyId: a.companyId, file: 'cenovnik.pdf', text: TEXT });
    assert.equal(await tenant((trx) => loadPriceListText(trx, a.documentId)), null); // the fixture's invoice
  });

  test('a stored proposal applies nothing; confirming verified rows creates the price list with document-line sources', async () => {
    const proposalId = await propose(1);
    assert.deepEqual(await priceLists(), []);

    const stored = await tenant((trx) => trx.selectFrom('price_list_proposal').selectAll().where('id', '=', proposalId).executeTakeFirstOrThrow());
    assert.equal(stored.status, 'open');
    assert.deepEqual(
      stored.rows.map((r) => [r.code.value, r.line, r.problems.length]),
      [
        ['ML-28-1', 5, 0],
        ['ML-JG-180', 6, 0],
        ['ML-PV-400', 7, 0],
        ['ML-KR-1', 8, 1],
      ]
    );

    const confirm = (rows: number[]) =>
      tenant((trx) => confirmPriceListProposal(trx, { userId: a.userId }, { proposalId, name: 'Cenovnik C-2027-1', validFrom: '2027-01-01', rows }));
    await assert.rejects(confirm([0, 3]), /row 3 \(ML-KR-1\) is not verified/);
    await assert.rejects(confirm([]), /no rows chosen/);
    assert.deepEqual(await priceLists(), []);

    const priceListId = await confirm([0, 1, 2]);
    const [list] = await priceLists();
    assert.equal(list?.id, priceListId);
    assert.equal(list?.document_id, documentId);
    assert.equal(list?.valid_from, '2027-01-01');

    const created = await tenant((trx) =>
      trx.selectFrom('price_list_line').select(['supplier_code', 'unit_price', 'vat_rate', 'valid_from', 'source']).where('price_list_id', '=', priceListId).orderBy('supplier_code').execute()
    );
    const cite = (n: number): SourceRef => ({ documentId, locator: { kind: 'line', n }, quote: lines[n - 1]! });
    assert.deepEqual(
      created.map((l) => [l.supplier_code, l.unit_price.toFixed(), l.vat_rate.toNumber(), l.valid_from, l.source]),
      [
        ['ML-28-1', '98', 20, '2027-01-01', cite(5)],
        ['ML-JG-180', '1250.5', 20, '2027-01-01', cite(6)],
        ['ML-PV-400', '12.345', 10, '2027-02-01', cite(7)], // printed "od 01.02.2027": a price change from that day
      ]
    );

    const decided = await tenant((trx) => trx.selectFrom('price_list_proposal').selectAll().where('id', '=', proposalId).executeTakeFirstOrThrow());
    assert.equal(decided.status, 'confirmed');
    assert.equal(decided.price_list_id, priceListId);
    assert.equal(decided.decided_by, a.userId);
    const actions = await tenant((trx) => trx.selectFrom('audit_log').select('action').where('entity_type', '=', 'price_list_proposal').where('entity_id', '=', proposalId).execute());
    assert.deepEqual(actions.map((r) => r.action), ['price_list_proposal.confirm']);
    await assert.rejects(confirm([0]), /already confirmed/);
  });

  test('a rejected proposal imports nothing', async () => {
    const listsBefore = (await priceLists()).length;
    const proposalId = await propose(2);
    await tenant((trx) => rejectPriceListProposal(trx, { userId: a.userId }, proposalId));
    const row = await tenant((trx) => trx.selectFrom('price_list_proposal').select(['status', 'price_list_id']).where('id', '=', proposalId).executeTakeFirstOrThrow());
    assert.deepEqual(row, { status: 'rejected', price_list_id: null });
    assert.equal((await priceLists()).length, listsBefore);
    await assert.rejects(tenant((trx) => rejectPriceListProposal(trx, { userId: a.userId }, proposalId)), /already rejected/);
  });
});
