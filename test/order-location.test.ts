import { test } from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_LOCATION, loadDataset } from '../src/data/load.js';
import { periodResult, stockCheck, weeklyTrend } from '../packages/domain/src/analytics.js';
import { atLocation, FILES, ref, type Dataset, type Location, type Sale } from '../packages/domain/src/dataset.js';
import { addDays, belgradeLocal, businessDay } from '../packages/domain/src/dates.js';
import { Decimal, toMinor } from '../packages/domain/src/money.js';
import { buildLots, dailyDemand, lotRisk, productProfit, replenishment, salesByPeriod, type NoteLot } from '../packages/domain/src/planning.js';

const ds = loadDataset();
const main = DEFAULT_LOCATION.id;

// Deterministic Fisher-Yates shuffle (Park-Miller), so a failure is reproducible.
function shuffled<T>(rows: T[], seed = 7): T[] {
  const out = [...rows];
  let x = seed;
  for (let i = out.length - 1; i > 0; i--) {
    x = (x * 48_271) % 2_147_483_647;
    const j = x % (i + 1);
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

test('shuffled sales give identical results', () => {
  const mixed: Dataset = { ...ds, sales: shuffled(ds.sales) };
  assert.notDeepEqual(mixed.sales.slice(0, 5), ds.sales.slice(0, 5));
  assert.deepEqual(weeklyTrend(mixed), weeklyTrend(ds));
  assert.deepEqual(periodResult(mixed), periodResult(ds));
  assert.deepEqual(stockCheck(mixed), stockCheck(ds));
  assert.deepEqual(salesByPeriod(mixed), salesByPeriod(ds));
  assert.deepEqual(dailyDemand(mixed), dailyDemand(ds));
  assert.deepEqual(productProfit(mixed), productProfit(ds));
  const plan = (d: Dataset) => {
    const { rows, uncovered } = lotRisk(d, buildLots(d, [], main).lots);
    return { rows, uncovered, repl: replenishment(d, rows, null, uncovered) };
  };
  assert.deepEqual(plan(mixed), plan(ds));
});

// Two cafés selling one bottled juice for 7 days: A sells 2 a day, B 3 a day.
// Each received its own lot with the same expiry.
function twoLocations(): { ds: Dataset; lots: NoteLot[] } {
  const start = '2026-12-01';
  const sales: Sale[] = [];
  for (const [locationId, qty] of [['A', 2], ['B', 3]] as const) {
    for (let i = 0; i < 7; i++) {
      const date = addDays(start, i);
      sales.push({ line: sales.length + 2, source: ref(FILES.sales, sales.length + 2), locationId, date, time: '10:00:00', businessDay: date, receipt: `${locationId}${i}`, refund: false, code: 1, name: 'Sok', qty: new Decimal(qty), unitPrice: new Decimal(120), amount: toMinor(qty * 120), vatRate: 20, paymentMethod: 'card' });
    }
  }
  const t: Dataset = {
    sales,
    purchases: [{ line: 2, source: ref(FILES.purchases, 2), date: start, supplier: 'Dobavljač (izmišljeno)', invoiceNo: 'F-1', noteNo: 'OT-A', supplierCode: 'S-1', name: 'Sok 0,2 l', unit: 'kom', qty: new Decimal(50), price: new Decimal(50), vatRate: 20, totalInclVat: toMinor(3000) }],
    costs: [],
    products: [{ code: 1, source: ref(FILES.products), name: 'Sok', price: new Decimal(120), vatRate: 20, group: 'sok', noteName: 'Sok 0,2 l' }],
    materials: new Map([['Sok 0,2 l', { key: 'Sok 0,2 l', source: ref(FILES.recipes), noteName: 'Sok 0,2 l', unit: 'kom', factor: 1, supplierCodes: ['S-1'] }]]),
    recipes: new Map([[1, [{ material: 'Sok 0,2 l', source: ref(FILES.recipes), qty: 1 }]]]),
  };
  const lot = (locationId: string, quantity: number): NoteLot => ({ locationId, noteNo: `OT-${locationId}`, deliveryDate: start, code: 'S-1', quantity: new Decimal(quantity), expiryDate: '2027-06-01', source: ref('test') });
  return { ds: t, lots: [lot('A', 20), lot('B', 30)] };
}

test('two locations: separate per-location results and a correct company total', () => {
  const { ds: t, lots: noteLots } = twoLocations();
  const units = (d: Dataset) => salesByPeriod(d).filter((r) => r.period === 'day').map((r) => r.units);
  assert.deepEqual(units(atLocation(t, 'A')), Array(7).fill(2));
  assert.deepEqual(units(atLocation(t, 'B')), Array(7).fill(3));
  assert.deepEqual(units(t), Array(7).fill(5));
  assert.deepEqual(weeklyTrend(atLocation(t, 'A'))[0]!.weeks, [14]);
  assert.deepEqual(weeklyTrend(atLocation(t, 'B'))[0]!.weeks, [21]);
  assert.deepEqual(weeklyTrend(t)[0]!.weeks, [35]);

  // A lot only serves its own location's sales.
  const { lots } = buildLots(t, noteLots, 'A');
  const { rows, uncovered } = lotRisk(t, lots);
  assert.deepEqual(
    rows.map((r) => [r.locationId, r.delivered, r.usedByAsOf, r.remainingAsOf]),
    [['A', 20, 14, 6], ['B', 30, 21, 9]]
  );
  assert.equal(uncovered.size, 0);

  const stock = (d: Dataset, lotRows: typeof rows) => replenishment(d, lotRows, null, uncovered)[0]!;
  const a = stock(atLocation(t, 'A'), rows.filter((r) => r.locationId === 'A'));
  const b = stock(atLocation(t, 'B'), rows.filter((r) => r.locationId === 'B'));
  const total = stock(t, rows);
  assert.deepEqual([a.bookStock, a.avgDailyDemand], [6, 1]);
  assert.deepEqual([b.bookStock, b.avgDailyDemand], [9, 1.5]);
  assert.deepEqual([total.bookStock, total.avgDailyDemand], [a.bookStock + b.bookStock, a.avgDailyDemand + b.avgDailyDemand]);
});

test('sales around midnight land on the correct Belgrade business day', () => {
  // Belgrade is UTC+1 in winter and UTC+2 in summer.
  assert.deepEqual(belgradeLocal('2026-12-24T22:59:59Z'), { date: '2026-12-24', time: '23:59:59' });
  assert.deepEqual(belgradeLocal('2026-12-24T23:00:00Z'), { date: '2026-12-25', time: '00:00:00' });
  assert.deepEqual(belgradeLocal('2026-07-01T21:59:59Z'), { date: '2026-07-01', time: '23:59:59' });
  assert.deepEqual(belgradeLocal('2026-07-01T22:00:00Z'), { date: '2026-07-02', time: '00:00:00' });
  assert.equal(addDays('2026-03-28', 2), '2026-03-30'); // across the DST change

  // A café open past midnight with a 04:00 cut-off: 01:30 still counts for the day before.
  const midnight: Location = { id: main, dayCutoff: '00:00' };
  const late: Location = { id: main, dayCutoff: '04:00' };
  assert.equal(businessDay('2026-12-25', '01:30:00', midnight.dayCutoff), '2026-12-25');
  assert.equal(businessDay('2026-12-25', '01:30:00', late.dayCutoff), '2026-12-24');
  assert.equal(businessDay('2026-12-25', '03:59:59', late.dayCutoff), '2026-12-24');
  assert.equal(businessDay('2026-12-25', '04:00:00', late.dayCutoff), '2026-12-25');

  // UTC timestamps from an export, grouped by business day.
  const sale = (line: number, instant: string, location: Location): Sale => {
    const { date, time } = belgradeLocal(instant);
    return { line, source: ref(FILES.sales, line), locationId: location.id, date, time, businessDay: businessDay(date, time, location.dayCutoff), receipt: `R${line}`, refund: false, code: 1, name: 'Sok', qty: new Decimal(1), unitPrice: new Decimal(120), amount: toMinor(120), vatRate: 20, paymentMethod: 'card' };
  };
  const days = (location: Location) =>
    salesByPeriod({ ...twoLocations().ds, sales: ['2026-12-24T22:30:00Z', '2026-12-24T23:30:00Z', '2026-12-25T02:30:00Z'].map((at, i) => sale(i + 2, at, location)) })
      .filter((r) => r.period === 'day')
      .map((r) => [r.key, r.units]);
  assert.deepEqual(days(midnight), [['2026-12-24', 1], ['2026-12-25', 2]]); // 23:30, then 00:30 and 03:30
  assert.deepEqual(days(late), [['2026-12-24', 3]]);
});
