// Acceptance for E03-T5: the repositories build the same domain inputs from
// the seeded demo tenant as the fixture loader builds from data/, so the
// analytics, planning and the three-way match give the same figures, and
// every row cites a database row.

import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { after, before, describe, test } from 'node:test';

import { periodResult, priceChanges, stockCheck, unitMargins, weeklyTrend } from '../../domain/src/analytics.js';
import { blockingFailures, findSupplier, DEFAULT_POLICY, matchInvoice, registerLines, type Check, type Policy, type Supplier } from '../../domain/src/ap.js';
import { textRef, type Dataset } from '../../domain/src/dataset.js';
import { toMinor, toRsdNumber } from '../../domain/src/money.js';
import { buildLots, lotRisk, periodComparison, productProfit, promotionCandidates, replenishment, salesByPeriod, type NoteLot } from '../../domain/src/planning.js';
import { formatRef, type SourceRef } from '../../domain/src/sources.js';
import { seedDemo, type DemoTenant } from '../../../scripts/seed-demo.js';
import {
  DATA_DIR,
  DEFAULT_LOCATION,
  loadCases,
  loadDataset as loadFileDataset,
  loadMaster,
  loadPlanningParams as loadFilePlanningParams,
  matchInputOf,
} from '../../../src/data/load.js';
import { idealInvoice, idealNote } from '../../../test/ideal.js';
import { loadDataset, loadMatchInputs, loadPlanningParams, type LoadedMatchInput } from '../src/repositories/index.js';
import { withTenant } from '../src/tx.js';
import { createTestDatabase, SKIP_WITHOUT_DB, type TestDatabase } from './helpers.js';

const FROM = '2026-11-26';
const TO = '2026-12-25';
const POLICY: Policy = { ...DEFAULT_POLICY, approvalLimitRsd: toMinor(50_000) };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// The figures of a row without its sources (file refs vs database refs) or
// location id ('main' vs the location row), as JSON with sorted keys (jsonb
// doesn't keep key order): money as para strings, decimals as strings.
const STRIP = new Set(['source', 'sources', 'locationId']);
const figures = (value: unknown): string =>
  JSON.stringify(value, function (this: Record<string, unknown>, key: string, v: unknown) {
    if (STRIP.has(key)) return undefined;
    const raw = this[key];
    if (typeof raw === 'bigint') return `${raw}`;
    if (raw instanceof Map) return [...raw];
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) return Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    return v;
  });
const sameRows = (db: readonly unknown[], file: readonly unknown[], what: string) =>
  assert.deepEqual(db.map(figures).sort(), file.map(figures).sort(), what);

const isDbRow = (ref: SourceRef, table: string) =>
  ref.locator.kind === 'row' && ref.locator.table === table && UUID.test(ref.locator.id) && UUID.test(ref.documentId ?? '');
// A master-data row: no document, a uuid and the row's version.
const isMasterRow = (ref: SourceRef, table: string) =>
  ref.locator.kind === 'row' && ref.locator.table === table && UUID.test(ref.locator.id) && typeof ref.locator.version === 'number';
// A fixture-file ref ("nabavne_cene.csv:45", "dobavljaci.json"); \b also
// catches a file name followed by a note.
const isFileRef = (ref: SourceRef) => ref.locator.kind === 'row' && /\.(csv|json)\b/.test(ref.locator.table);
const HISTORY_CHECKS = new Set(['bank_account_changed', 'duplicate_invoice', 'duplicate_amount', 'already_paid']);
const contact = (s: Supplier | undefined) => s && { naziv: s.naziv, pib: s.pib, racun: s.racun, email: s.email, telefon: s.telefon };

describe('repositories on the seeded demo tenant', { skip: SKIP_WITHOUT_DB }, () => {
  let t: TestDatabase;
  let demo: DemoTenant;
  let db: Dataset;
  let inputs: Map<string, LoadedMatchInput>; // by case ref ("04")
  const file = loadFileDataset();

  before(async () => {
    t = await createTestDatabase();
    demo = await seedDemo(t.app, t.admin);
    db = (await withTenant(t.app, demo.orgId, (trx) => loadDataset(trx, demo.companyId, demo.locationId, FROM, TO)))!;
    inputs = new Map();
    await withTenant(t.app, demo.orgId, async (trx) => {
      for (const [ref, caseId] of demo.caseIds) inputs.set(ref, (await loadMatchInputs(trx, caseId))!);
    });
  });
  after(() => t?.drop());

  // Lots from the confirmed receipts.
  const dbNoteLots = (): NoteLot[] =>
    [...inputs.values()].flatMap(({ receipt }) =>
      receipt.doc.lines.map((l) => ({ locationId: demo.locationId, noteNo: receipt.doc.noteNumber.value, deliveryDate: receipt.doc.deliveryDate.value, code: l.code, quantity: l.quantity, expiryDate: l.expiryDate, source: receipt.ref }))
    );

  test('every sale, purchase and cost cites its database row', () => {
    assert.ok(db, 'dataset loaded');
    assert.equal(db.sales.length, 2000);
    assert.equal(db.purchases.length, 51);
    assert.equal(db.costs.length, file.costs.filter((c) => c.month >= FROM.slice(0, 7) && c.month <= TO.slice(0, 7)).length);
    assert.deepEqual(db.sales.map((s) => s.line), file.sales.map((s) => s.line));
    assert.ok(db.sales.every((s) => isDbRow(s.source, 'pos_receipt_line') && s.locationId === demo.locationId));
    assert.ok(db.purchases.every((p) => isDbRow(p.source, 'purchase_register_line')));
    assert.ok(db.costs.every((c) => isDbRow(c.source, 'operating_cost')));
    assert.equal(new Set(db.sales.map((s) => formatRef(s.source))).size, db.sales.length, 'one row, one ref');
  });

  test('catalogue, materials and recipes match the fixture files', () => {
    sameRows(db.products, file.products, 'products');
    sameRows([...db.materials.values()], [...file.materials.values()], 'materials');
    assert.deepEqual(
      [...db.recipes].map(([code, parts]) => [code, figures([...parts].sort((a, b) => a.material.localeCompare(b.material)))]).sort(),
      [...file.recipes].filter(([, parts]) => parts.length).map(([code, parts]) => [code, figures([...parts].sort((a, b) => a.material.localeCompare(b.material)))]).sort()
    );
  });

  test('stock check: only Schweppes Tonic is sold beyond deliveries (28 vs 24)', () => {
    const oversold = stockCheck(db).filter((r) => r.oversold);
    assert.equal(oversold.length, 1);
    const tonic = oversold[0]!;
    assert.equal(tonic.item, 'Schweppes Tonic Water 0,25 l');
    assert.equal(tonic.delivered, 24);
    assert.equal(tonic.used, 28);
    assert.deepEqual(tonic.firstOversell, { line: 1905, receipt: 'AB12CD34-EF56GH78-2193', date: '2026-12-24', time: '13:41:04', used: 25, delivered: 24 });
    const row1905 = db.sales.find((s) => s.line === 1905)!;
    assert.ok(tonic.sources.map(formatRef).includes(formatRef(row1905.source)));
  });

  test('weekly trend flags only Karamel latte (39/27/22/7)', () => {
    const flagged = weeklyTrend(db).filter((r) => r.flagged);
    assert.deepEqual(flagged.map((r) => [r.name, r.weeks, r.changePct]), [['Karamel latte', [39, 27, 22, 7], -82.05]]);
  });

  test('espresso margin 88,75 % → 84,42 %', () => {
    const espresso = unitMargins(db).find((r) => r.name === 'Espresso')!;
    assert.deepEqual([toRsdNumber(espresso.costBefore), toRsdNumber(espresso.costAfter), espresso.marginBeforePct, espresso.marginAfterPct], [18.75, 25.96, 88.75, 84.42]);
  });

  test('period result turns from profit to loss (30.079,68 → −16.998,72)', () => {
    const { pnl, costChanges } = periodResult(db);
    assert.deepEqual(
      pnl.map((r) => [r.id, r.days, ...[r.netSales, r.cogs, r.fixedCosts, r.monthlyResult].map(toRsdNumber)]),
      [
        ['PNL-BEFORE', 14, 204099.24, 50575.39, 298900, 30079.68],
        ['PNL-AFTER', 16, 240394.7, 63087.35, 349450, -16998.72],
      ]
    );
    assert.deepEqual(
      costChanges.map((r) => [r.category, toRsdNumber(r.delta)]),
      [['Kirija', 14250], ['Struja', 18000], ['Provizija kartice', 300], ['Održavanje', 18000]]
    );
  });

  test('profit by product: espresso ranks first', () => {
    const espresso = productProfit(db).find((r) => r.name === 'Espresso')!;
    assert.deepEqual([espresso.rank, espresso.units, ...[espresso.grossProfit, espresso.avgProfitPerUnit, espresso.currentProfitPerUnit].map(toRsdNumber)], [1, 339, 48701.75, 143.66, 140.71]);
  });

  test('analytics and planning give the same figures on database and file inputs', () => {
    sameRows(stockCheck(db), stockCheck(file), 'stockCheck');
    sameRows(weeklyTrend(db), weeklyTrend(file), 'weeklyTrend');
    sameRows(priceChanges(db), priceChanges(file), 'priceChanges');
    sameRows(unitMargins(db), unitMargins(file), 'unitMargins');
    const [dbPnl, filePnl] = [periodResult(db), periodResult(file)];
    sameRows(dbPnl.pnl, filePnl.pnl, 'periodResult.pnl');
    sameRows(dbPnl.costChanges, filePnl.costChanges, 'periodResult.costChanges');
    sameRows(productProfit(db), productProfit(file), 'productProfit');
    sameRows(salesByPeriod(db), salesByPeriod(file), 'salesByPeriod');
    const [dbCmp, fileCmp] = [periodComparison(db), periodComparison(file)];
    sameRows(dbCmp.rows, fileCmp.rows, 'periodComparison');
    assert.deepEqual(dbCmp.monthly, fileCmp.monthly);
  });

  test('every analytics row cites at least one source', () => {
    const rows: { sources: SourceRef[] }[] = [
      ...stockCheck(db),
      ...weeklyTrend(db),
      ...priceChanges(db),
      ...unitMargins(db),
      ...periodResult(db).pnl,
      ...periodResult(db).costChanges,
      ...productProfit(db),
      ...periodComparison(db).rows,
    ];
    assert.ok(rows.every((r) => r.sources.length > 0));
    assert.ok(salesByPeriod(db).every((r) => r.source.locator.kind === 'row' && r.source.locator.table === 'pos_receipt_line' && UUID.test(r.source.documentId ?? '')));
  });

  test('planning parameters are the synthetic ones from planiranje.json', async () => {
    const params = await withTenant(t.app, demo.orgId, (trx) => loadPlanningParams(trx, demo.companyId));
    const { source, leadTimeSources, ...values } = params!;
    const { source: _fileSource, leadTimeSources: _fileLeadTimeSources, ...fileValues } = loadFilePlanningParams()!;
    assert.deepEqual(values, fileValues);
    assert.equal(params!.synthetic, true);
    assert.ok(isMasterRow(source, 'planning_params'));
    assert.deepEqual(Object.keys(leadTimeSources).sort(), Object.keys(values.leadTimeDays).sort());
    assert.ok(Object.values(leadTimeSources).every((r) => isMasterRow(r, 'planning_params')));
  });

  test('lots and replenishment from confirmed receipts give the same figures as from delivery notes', async () => {
    // Lots from the confirmed receipts (database) and from the delivery notes as read (files).
    const dbLots = dbNoteLots();
    const fileLots: NoteLot[] = loadCases(readdirSync(DATA_DIR + 'text')).flatMap((c) => {
      const n = idealNote(c.noteText);
      return n.lines.map((l) => ({ locationId: DEFAULT_LOCATION.id, noteNo: n.noteNumber.value, deliveryDate: n.deliveryDate.value, code: l.code, quantity: l.quantity, expiryDate: l.expiryDate, source: textRef(`text/${c.noteFile}`, l.quote) }));
    });
    const dbRisk = lotRisk(db, buildLots(db, dbLots, demo.locationId).lots);
    const fileRisk = lotRisk(file, buildLots(file, fileLots, DEFAULT_LOCATION.id).lots);
    sameRows(dbRisk.rows, fileRisk.rows, 'lotRisk');
    assert.equal(figures(dbRisk.uncovered), figures(fileRisk.uncovered));
    assert.equal(dbRisk.uncovered.get('Schweppes Tonic Water 0,25 l'), 4);
    const oat = dbRisk.rows.find((r) => r.item === 'Biljni napitak ovas 1 l' && r.noteNo === 'MD-OTP-55271')!;
    assert.deepEqual([oat.status, oat.remainingAsOf, oat.costAtRisk === null ? null : toRsdNumber(oat.costAtRisk)], ['expired_on_arrival', 12, 3120]);

    const params = await withTenant(t.app, demo.orgId, (trx) => loadPlanningParams(trx, demo.companyId));
    sameRows(replenishment(db, dbRisk.rows, params, dbRisk.uncovered), replenishment(file, fileRisk.rows, loadFilePlanningParams(), fileRisk.uncovered), 'replenishment');
    assert.ok(dbRisk.rows.every((r) => r.sources.length > 0));
  });

  test('matchInvoice gives the same checks on database and file inputs for all 7 cases', () => {
    const master = loadMaster();
    const strip = (checks: Check[]) => checks.map(({ sources: _sources, ...rest }) => figures(rest));
    assert.deepEqual([...inputs.keys()].sort(), ['01', '03', '04', '05', '06', '07', '08']);
    for (const c of loadCases(readdirSync(DATA_DIR + 'text'))) {
      c.invoice = idealInvoice(c.invoiceText);
      c.note = idealNote(c.noteText);
      const fromFiles = { ...matchInputOf(c, file.purchases, master), policy: POLICY };
      const fromDb = inputs.get(c.id)!;
      assert.equal(fromDb.invoice.text, c.invoiceText, `case ${c.id} invoice text`);
      assert.equal(fromDb.receipt.text, c.noteText, `case ${c.id} delivery note text`);
      assert.equal(figures(fromDb.invoice.doc), figures(fromFiles.invoice.doc), `case ${c.id} invoice`);
      assert.equal(figures(fromDb.receipt.doc), figures(fromFiles.receipt.doc), `case ${c.id} receipt`);
      assert.equal(fromDb.invoice.registerNo, fromFiles.invoice.registerNo);
      sameRows(fromDb.priceLines, registerLines(file.purchases, fromFiles.invoice.registerNo), `case ${c.id} price lines`);
      const s = findSupplier(master, c.invoice.supplierPib.value);
      assert.deepEqual(contact(fromDb.supplier), contact(s), `case ${c.id} supplier`);
      assert.deepEqual(fromDb.payer, { naziv: master.platilac.naziv, pib: master.platilac.pib, racun: master.platilac.racun });
      assert.deepEqual(fromDb.policy, POLICY);
      // The E10-T3 history checks run on database inputs only (the files have
      // no other cases, payments or account statuses); on the demo they pass.
      const dbChecks = matchInvoice(fromDb);
      const history = dbChecks.filter((x) => HISTORY_CHECKS.has(x.name));
      assert.deepEqual(history.map((x) => [x.name, x.ok]), [['bank_account_changed', true], ['duplicate_invoice', true], ['already_paid', true]], `case ${c.id} history checks`);
      assert.deepEqual(strip(dbChecks.filter((x) => !HISTORY_CHECKS.has(x.name))), strip(matchInvoice(fromFiles)), `case ${c.id} checks`);
    }

    const failed = (ref: string) => blockingFailures({ checks: matchInvoice(inputs.get(ref)!) }).map((x) => [x.name, toRsdNumber(x.impactRsd)]);
    assert.deepEqual(failed('01'), []);
    assert.deepEqual(failed('03'), [['expired MD-MB-1000', 3744]]);
    assert.deepEqual(failed('04'), [['price OPT-CC-025', 806.4]]);
    assert.deepEqual(failed('05'), [['quantity ZP-ESP-1000', 5880]]);
    assert.deepEqual(failed('06'), []);
    assert.deepEqual(failed('07'), [['quantity OPT-SP-025', 2016]]);
    assert.deepEqual(failed('08'), [['quantity HS-JL-050', 2880]]);
  });

  test('match inputs cite the stored documents and register rows', () => {
    for (const [ref, m] of inputs) {
      assert.ok(UUID.test(m.invoice.ref.documentId ?? '') && m.invoice.ref.sha256, `case ${ref} invoice ref`);
      assert.ok(UUID.test(m.receipt.ref.documentId ?? '') && m.receipt.ref.sha256, `case ${ref} receipt ref`);
      assert.ok(m.priceLines.every((p) => isDbRow(p.source, 'purchase_register_line')), `case ${ref} price lines`);
      assert.ok(matchInvoice(m).every((x) => x.sources.length > 0), `case ${ref} check sources`);
    }
  });

  test('no check, analytics row or planning row cites a fixture file', async () => {
    assert.ok(db.products.every((p) => isMasterRow(p.source, 'product')));
    assert.ok([...db.materials.values()].every((m) => isMasterRow(m.source, 'item')));
    assert.ok([...db.recipes.values()].flat().every((c) => isMasterRow(c.source, 'recipe_line')));
    for (const [ref, m] of inputs) {
      assert.ok(!m.supplier || (isMasterRow(m.supplier.source, 'supplier') && isMasterRow(m.supplier.accountSource, 'supplier_bank_account')), `case ${ref} supplier`);
    }

    const params = await withTenant(t.app, demo.orgId, (trx) => loadPlanningParams(trx, demo.companyId));
    const { rows: lots, uncovered } = lotRisk(db, buildLots(db, dbNoteLots(), demo.locationId).lots);
    const rows: { sources: SourceRef[] }[] = [
      ...[...inputs.values()].flatMap((m) => matchInvoice(m)),
      ...stockCheck(db),
      ...weeklyTrend(db),
      ...priceChanges(db),
      ...unitMargins(db),
      ...periodResult(db).pnl,
      ...periodResult(db).costChanges,
      ...productProfit(db),
      ...periodComparison(db).rows,
      ...lots,
      ...promotionCandidates(db, lots),
      ...replenishment(db, lots, params, uncovered),
      ...replenishment(db, lots, null, uncovered),
    ];
    const fileRefs = rows.flatMap((r) => r.sources).filter(isFileRef).map(formatRef);
    assert.deepEqual([...new Set(fileRefs)], []);
    assert.ok(!salesByPeriod(db).some((r) => isFileRef(r.source)));
  });

  test('another tenant sees nothing', async () => {
    const other = '00000000-0000-4000-8000-00000000e002';
    await withTenant(t.app, other, async (trx) => {
      assert.equal(await loadDataset(trx, demo.companyId, demo.locationId, FROM, TO), null);
      assert.equal(await loadMatchInputs(trx, demo.caseIds.get('04')!), null);
      assert.equal(await loadPlanningParams(trx, demo.companyId), null);
    });
  });
});
