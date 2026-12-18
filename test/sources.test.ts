import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';

import { DEFAULT_LOCATION, loadCases, loadDataset, loadMaster, loadPlanningParams, matchInputOf } from '../src/data/load.js';
import { MATCH_DEFAULTS, matchInvoice, missingDocuments } from '../packages/domain/src/ap.js';
import { periodResult, priceChanges, stockCheck, unitMargins, weeklyTrend } from '../packages/domain/src/analytics.js';
import { chronological, FILES, ref, textRef } from '../packages/domain/src/dataset.js';
import { parseFindings } from '../packages/domain/src/findings.js';
import { buildLots, lotRisk, periodComparison, productProfit, promotionCandidates, replenishment, salesByPeriod, type NoteLot } from '../packages/domain/src/planning.js';
import { formatRef, spanRef, type SourceRef } from '../packages/domain/src/sources.js';
import { idealInvoice, idealNote } from './ideal.js';

const ds = loadDataset();

test('formatRef prints the old source strings for the synthetic dataset', () => {
  assert.equal(formatRef(ref(FILES.purchases, 45)), 'nabavne_cene.csv:45');
  assert.equal(formatRef(ref(FILES.suppliers)), 'dobavljaci.json');
  assert.equal(formatRef(ref(FILES.sales, '2..1999 (55 rows)')), 'promet_2026-11-26_do_2026-12-25.csv:2..1999 (55 rows)');
  assert.equal(formatRef(textRef('text/faktura-04-optima.txt')), 'text/faktura-04-optima.txt');
  assert.equal(formatRef(textRef('text/otpremnica-03.txt', '1. MD-MB-1000 Mleko 12 kom')), 'text/otpremnica-03.txt: "1. MD-MB-1000 Mleko 12 kom"');
});

test('spanRef prints the row span analytics cited before rows carried sources', () => {
  const karamel = chronological(ds.sales).filter((s) => s.code === 106);
  const pinned = 'promet_2026-11-26_do_2026-12-25.csv:79..1839 (91 rows, code 106)';
  assert.deepEqual(spanRef(karamel, 'code 106').map(formatRef), [pinned]);
  assert.deepEqual(weeklyTrend(ds).find((r) => r.code === 106)!.sources.map(formatRef), [pinned]);
  assert.deepEqual(spanRef([]), []);
  // One span per table; non-row sources are cited one by one, without repeats.
  const note = textRef('text/otpremnica-03.txt', 'x');
  const mixed = [ds.sales[0]!, ds.costs[0]!, ds.sales[1]!, { source: note }, { source: note }];
  assert.deepEqual(spanRef(mixed).map(formatRef), [
    'promet_2026-11-26_do_2026-12-25.csv:2..3 (2 rows)',
    'troskovi.csv:2..2 (1 rows)',
    'text/otpremnica-03.txt: "x"',
  ]);
});

// Every computed check and row must cite at least one source.
const unsourced = (rows: { id?: string; name?: string; sources: SourceRef[] }[]) => rows.filter((r) => r.sources.length === 0).map((r) => r.id ?? r.name);

test('every check, analytics row and planning row has at least one source', () => {
  const master = loadMaster();
  const cases = loadCases(readdirSync(new URL('../data/text/', import.meta.url)));
  for (const c of cases) {
    c.invoice = idealInvoice(c.invoiceText);
    c.note = idealNote(c.noteText);
    const checks = matchInvoice({ ...matchInputOf(c, ds.purchases, master), policy: MATCH_DEFAULTS });
    assert.ok(checks.length > 0);
    assert.deepEqual(unsourced(checks), [], c.invoiceFile);
  }

  const { pnl, costChanges } = periodResult(ds);
  assert.deepEqual(unsourced(stockCheck(ds)), []);
  assert.deepEqual(unsourced(weeklyTrend(ds)), []);
  assert.deepEqual(unsourced(priceChanges(ds)), []);
  assert.deepEqual(unsourced(unitMargins(ds)), []);
  assert.deepEqual(unsourced(pnl), []);
  assert.deepEqual(unsourced(costChanges), []);
  assert.deepEqual(unsourced(missingDocuments(ds.purchases, [])), []);

  const noteLots: NoteLot[] = cases.flatMap((c) =>
    c.note!.lines.map((l) => ({ locationId: DEFAULT_LOCATION.id, noteNo: c.note!.noteNumber.value, deliveryDate: c.note!.deliveryDate.value, code: l.code, quantity: l.quantity, expiryDate: l.expiryDate, source: textRef(`text/${c.noteFile}`, l.quote) }))
  );
  const { rows: lots, uncovered } = lotRisk(ds, buildLots(ds, noteLots, DEFAULT_LOCATION.id).lots);
  assert.deepEqual(unsourced(salesByPeriod(ds).map((r) => ({ id: `${r.period} ${r.key} ${r.code}`, sources: [r.source] }))), []);
  assert.deepEqual(unsourced(productProfit(ds)), []);
  assert.deepEqual(unsourced(periodComparison(ds).rows), []);
  assert.deepEqual(unsourced(lots), []);
  assert.deepEqual(unsourced(promotionCandidates(ds, lots)), []);
  assert.deepEqual(unsourced(replenishment(ds, lots, null, uncovered)), []);
  assert.deepEqual(unsourced(replenishment(ds, lots, loadPlanningParams(), uncovered)), []);
});

test('an accepted finding carries the sources of the row it cites', () => {
  const rows = new Map(weeklyTrend(ds).map((r) => [r.id, r]));
  const answer = JSON.stringify({ findings: [{ id: 'TREND-106', severity: 'high', headline: 'Karamel latte is falling', explanation: '', action: 'Check the recipe' }] });
  const parsed = parseFindings(answer, rows);
  assert.ok(parsed.ok);
  if (parsed.ok) assert.deepEqual(parsed.value.accepted[0]!.sources, rows.get('TREND-106')!.sources);
});
