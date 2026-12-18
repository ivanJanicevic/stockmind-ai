// Acceptance for E07-T3: price lists with validity dates drive the price
// checks. The demo tenant's 7 cases give the README decision table both
// without a price list (fallback to the purchase register) and with the
// agreed prices seeded as price lists from the register; a price change
// applies from its first day on; a new list closes the previous one.

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { blockingFailures, decide, matchInvoice } from '../../domain/src/ap.js';
import { addDays } from '../../domain/src/dates.js';
import { Decimal, toRsdNumber } from '../../domain/src/money.js';
import type { SourceRef } from '../../domain/src/sources.js';
import { seedDemo, type DemoTenant } from '../../../scripts/seed-demo.js';
import { auditTrail, type Actor } from '../src/audit.js';
import { importPriceListsFromRegister, readPriceListCsv } from '../src/import/priceLists.js';
import { agreedPrice, changePrice, createPriceList, loadMatchInputs, priceListLinesOn, type LoadedMatchInput } from '../src/repositories/index.js';
import { withTenant, type Tx } from '../src/tx.js';
import { createTestDatabase, SKIP_WITHOUT_DB, type TestDatabase } from './helpers.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ACTOR: Actor = { system: 'test' };
const isPriceListLine = (ref: SourceRef) => ref.locator.kind === 'row' && ref.locator.table === 'price_list_line' && UUID.test(ref.locator.id) && typeof ref.locator.version === 'number';
const rowId = (ref: SourceRef | undefined) => (ref?.locator.kind === 'row' ? ref.locator.id : undefined);

// The README decision table (test/ap.test.ts) and the holds behind it.
const DECISIONS = { '01': 'needs_approval', '03': 'held', '04': 'held', '05': 'held', '06': 'ready', '07': 'held', '08': 'held' };
const HOLDS = {
  '01': [],
  '03': [['expired MD-MB-1000', 3744]],
  '04': [['price OPT-CC-025', 806.4]],
  '05': [['quantity ZP-ESP-1000', 5880]],
  '06': [],
  '07': [['quantity OPT-SP-025', 2016]],
  '08': [['quantity HS-JL-050', 2880]],
};
const holds = (m: LoadedMatchInput) => blockingFailures({ checks: matchInvoice(m) }).map((x) => [x.name, toRsdNumber(x.impactRsd)]);
const decisionOf = (ref: string, m: LoadedMatchInput) => decide({ id: ref, invoice: m.invoice.doc, note: m.receipt.doc, errors: [], checks: matchInvoice(m) }, m.policy);
const table = (inputs: Map<string, LoadedMatchInput>) => ({
  decisions: Object.fromEntries([...inputs].map(([ref, m]) => [ref, decisionOf(ref, m)])),
  holds: Object.fromEntries([...inputs].map(([ref, m]) => [ref, holds(m)])),
});

test('a CSV price list is read through a column mapping, each line citing its text line', () => {
  const text = 'Šifra;Naziv;Cena bez PDV;PDV %\nOPT-CC-025;Coca-Cola 0,25 l;72,00;20\n\n;Napomena;;\nOPT-FA-025;Fanta 0,25 l;1.070,50;20%\n';
  const columns = { supplierCode: 'Šifra', unitPrice: 'Cena bez PDV', vatRate: 'PDV %' };
  const lines = readPriceListCsv(text, columns, 'doc-1');
  assert.deepEqual(
    lines.map((l) => [l.supplierCode, l.unitPrice.toFixed(2), l.vatRate, l.source]),
    [
      ['OPT-CC-025', '72.00', 20, { documentId: 'doc-1', locator: { kind: 'line', n: 2 }, quote: 'OPT-CC-025;Coca-Cola 0,25 l;72,00;20' }],
      ['OPT-FA-025', '1070.50', 20, { documentId: 'doc-1', locator: { kind: 'line', n: 5 }, quote: 'OPT-FA-025;Fanta 0,25 l;1.070,50;20%' }],
    ]
  );
  assert.throws(() => readPriceListCsv(text, { ...columns, unitPrice: 'Cena' }, 'doc-1'), /no column "Cena"/);
  assert.throws(() => readPriceListCsv('Šifra;Cena bez PDV;PDV %\nX-1;n/a;20\n', columns, 'doc-1'));
});

describe('price lists on the seeded demo tenant', { skip: SKIP_WITHOUT_DB }, () => {
  let t: TestDatabase;
  let demo: DemoTenant;
  const tenant = <T>(fn: (trx: Tx) => Promise<T>) => withTenant(t.app, demo.orgId, fn);
  const load = () =>
    tenant(async (trx) => {
      const inputs = new Map<string, LoadedMatchInput>();
      for (const [ref, caseId] of demo.caseIds) inputs.set(ref, (await loadMatchInputs(trx, caseId))!);
      return inputs;
    });
  const supplierOf = async (ref: string) => {
    const pib = (await load()).get(ref)!.invoice.doc.supplierPib.value;
    return tenant((trx) => trx.selectFrom('supplier').select('id').where('company_id', '=', demo.companyId).where('pib', '=', pib).executeTakeFirstOrThrow());
  };
  const priceOn = async (supplierId: string, code: string, day: string) => tenant((trx) => agreedPrice(trx, supplierId, code, day));

  before(async () => {
    t = await createTestDatabase();
    demo = await seedDemo(t.app, t.admin);
  });
  after(() => t?.drop());

  test('without a price list the match falls back to the purchase register: the decision table holds', async () => {
    const inputs = await load();
    for (const [ref, m] of inputs) {
      assert.equal(m.priceSource, 'purchase_register', `case ${ref}`);
      assert.ok(m.priceLines.length > 0 && m.priceLines.every((p) => p.source.locator.kind === 'row' && p.source.locator.table === 'purchase_register_line'), `case ${ref} register rows`);
    }
    assert.deepEqual(table(inputs), { decisions: DECISIONS, holds: HOLDS });
  });

  test('the agreed prices seeded as price lists reproduce the decision table', async () => {
    const seeded = await tenant((trx) => importPriceListsFromRegister(trx, demo, { name: 'Dogovorene cene iz knjige nabavki (sintetički)', validFrom: '2026-10-01' }, ACTOR));
    assert.ok(seeded.priceListIds.length > 0);
    assert.ok(seeded.skipped.every((s) => s.locator.kind === 'row' && s.locator.table === 'purchase_register_line'));

    const inputs = await load();
    for (const [ref, m] of inputs) {
      assert.equal(m.priceSource, 'price_list', `case ${ref}`);
      assert.ok(m.priceLines.every((p) => isPriceListLine(p.source)), `case ${ref} price lines cite price_list_line rows`);
      const checks = matchInvoice(m);
      assert.ok(checks.every((x) => x.sources.length > 0), `case ${ref} check sources`);
      assert.deepEqual(checks.filter((x) => x.name.startsWith('no_agreed_price')), [], `case ${ref} every invoiced code has an agreed price`);
      assert.equal(checks.find((x) => x.name === 'delivery_date'), undefined, `case ${ref}: no register receipt date to cross-check`);
    }
    assert.deepEqual(table(inputs), { decisions: DECISIONS, holds: HOLDS });

    // A code with no item mapping (returnable crates) still has its agreed price.
    const crate = inputs.get('08')!.priceLines.find((p) => p.supplierCode === 'HS-AMB-GJ')!;
    assert.equal(crate.price.toFixed(2), '0.00');

    const trail = await tenant((trx) => auditTrail(trx, { entity: 'price_list', id: seeded.priceListIds[0]! }));
    assert.deepEqual(trail.map((a) => a.action), ['price_list.create']);
  });

  test('a version change mid-period: the register price rise on 2026-12-10 starts a new line version', async () => {
    const { id: zrno } = await supplierOf('01');
    const before = await priceOn(zrno, 'ZP-ESP-1000', '2026-12-09');
    const from = await priceOn(zrno, 'ZP-ESP-1000', '2026-12-10');
    assert.equal(before!.price.toFixed(2), '2450.00');
    assert.equal(from!.price.toFixed(2), '3480.00');
    assert.notEqual(rowId(before!.source), rowId(from!.source));
    assert.equal(before!.source.locator.kind === 'row' && before!.source.locator.version, 2); // closed on 2026-12-09
    await tenant(async (trx) => {
      assert.deepEqual((await auditTrail(trx, { entity: 'price_list_line', id: rowId(before!.source)! })).map((a) => a.action), ['price_list_line.close']);
      assert.deepEqual((await auditTrail(trx, { entity: 'price_list_line', id: rowId(from!.source)! })).map((a) => a.action), ['price_list_line.create']);
    });
  });

  test('a price change effective on the delivery day applies to that delivery and not to earlier ones', async () => {
    const m = (await load()).get('04')!;
    const day = m.receipt.doc.deliveryDate.value;
    const invoiced = m.invoice.doc.lines.find((l) => l.code === 'OPT-CC-025')!.unitPrice;
    const { id: optima } = await supplierOf('04');
    const change = { supplierId: optima, supplierCode: 'OPT-CC-025', unitPrice: invoiced, vatRate: 20 };

    await tenant((trx) => changePrice(trx, { ...change, validFrom: addDays(day, 1) }, ACTOR));
    assert.deepEqual(holds((await load()).get('04')!), HOLDS['04'], 'a change from the next day does not reach this delivery');

    await tenant((trx) => changePrice(trx, { ...change, validFrom: day }, ACTOR));
    const now = (await load()).get('04')!;
    assert.deepEqual(holds(now), []);
    assert.notEqual(decisionOf('04', now), 'held');
    assert.equal((await priceOn(optima, 'OPT-CC-025', addDays(day, -1)))!.price.toFixed(2), '72.00');
    assert.ok((await priceOn(optima, 'OPT-CC-025', day))!.price.eq(invoiced));
    assert.ok((await priceOn(optima, 'OPT-CC-025', addDays(day, 1)))!.price.eq(invoiced));
  });

  test('validity edges: a new list closes the previous one the day before and covers only its own lines and dates', async () => {
    const { id: zrno } = await supplierOf('01');
    const listId = await tenant((trx) =>
      createPriceList(trx, demo, { supplierId: zrno, name: 'Cenovnik januar 2027 (sintetički)', validFrom: '2027-01-01', validTo: '2027-01-31', lines: [{ supplierCode: 'ZP-ESP-1000', unitPrice: new Decimal('3600'), vatRate: 20 }] }, ACTOR)
    );
    assert.equal((await priceOn(zrno, 'ZP-ESP-1000', '2026-12-31'))!.price.toFixed(2), '3480.00');
    assert.equal((await priceOn(zrno, 'ZP-ESP-1000', '2027-01-01'))!.price.toFixed(2), '3600.00');
    assert.equal((await priceOn(zrno, 'ZP-ESP-1000', '2027-01-31'))!.price.toFixed(2), '3600.00');
    assert.equal(await priceOn(zrno, 'ZP-ESP-1000', '2027-02-01'), undefined);
    assert.equal(await priceOn(zrno, 'ZP-DOM-0200', '2027-01-15'), undefined, 'a code missing from the new list has no agreed price');
    assert.equal((await priceOn(zrno, 'ZP-DOM-0200', '2026-12-31'))!.price.toFixed(2), '380.00');
    assert.deepEqual(await tenant((trx) => priceListLinesOn(trx, zrno, '2027-02-01')), [], 'the supplier has price lists, none in force: no fallback');

    await tenant(async (trx) => {
      const lists = await trx.selectFrom('price_list').select(['id', 'valid_from', 'valid_to', 'version']).where('supplier_id', '=', zrno).orderBy('valid_from').execute();
      assert.deepEqual(lists.map((l) => [l.valid_from, l.valid_to, l.version]), [['2026-10-01', '2026-12-31', 2], ['2027-01-01', '2027-01-31', 1]]);
      assert.equal(lists[1]!.id, listId);
      assert.deepEqual((await auditTrail(trx, { entity: 'price_list', id: lists[0]!.id })).map((a) => a.action), ['price_list.create', 'price_list.close']);
    });
    await assert.rejects(
      tenant((trx) => createPriceList(trx, demo, { supplierId: zrno, name: 'back-dated', validFrom: '2026-12-15', lines: [] }, ACTOR)),
      /a new list must start after it/
    );
    await assert.rejects(tenant((trx) => changePrice(trx, { supplierId: zrno, supplierCode: 'ZP-ESP-1000', validFrom: '2027-03-01', unitPrice: new Decimal(1), vatRate: 20 }, ACTOR)), /no price list in force/);
  });
});
