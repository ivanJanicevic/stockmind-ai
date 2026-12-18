import { test } from 'node:test';
import assert from 'node:assert/strict';

import { convertQty, mapLine, sameUnit, type KnownSupplierItem } from '../src/items.js';
import { Decimal } from '../src/money.js';

const d = (v: string | number) => new Decimal(v);
const eq = (actual: Decimal, expected: string) => assert.equal(actual.toFixed(), expected);

// Beans: counted per 1 kg pack, recipes in grams. One supplier sells single
// packs, another a carton of 6 packs.
const beans = { unit: 'kom', recipeUnit: 'g', recipeFactor: d(1000) };
const pack = { unit: 'kom', factor: d(1) };
const carton = { unit: 'kart', factor: d(6) };

test('convertQty converts between the supplier, stock and recipe units', () => {
  eq(convertQty(d(3), 'supplier', 'stock', beans, carton), '18');
  eq(convertQty(d(3), 'supplier', 'recipe', beans, carton), '18000');
  eq(convertQty(d('2.5'), 'stock', 'recipe', beans), '2500');
  eq(convertQty(d(18), 'stock', 'supplier', beans, carton), '3');
  eq(convertQty(d(9000), 'recipe', 'supplier', beans, carton), '1.5');
  eq(convertQty(d(7), 'recipe', 'stock', beans), '0.007');
  eq(convertQty(d(20), 'supplier', 'stock', beans, pack), '20');
  eq(convertQty(d('0.25'), 'stock', 'stock', beans), '0.25');
});

test('convertQty is exact on decimals that a float would round', () => {
  const milk = { unit: 'l', recipeUnit: 'ml', recipeFactor: d(1000) };
  const tetra = { unit: 'kom', factor: d('0.2') }; // 0,2 l pack
  eq(convertQty(d(3), 'supplier', 'stock', milk, tetra), '0.6');
  eq(convertQty(d('0.1'), 'supplier', 'recipe', milk, { unit: 'kom', factor: d('0.3') }), '30');
});

test('convertQty refuses a supplier unit without the supplier item and a non-positive factor', () => {
  assert.throws(() => convertQty(d(1), 'supplier', 'stock', beans), /needs the supplier item/);
  assert.throws(() => convertQty(d(1), 'supplier', 'stock', beans, { unit: 'kom', factor: d(0) }), /positive/);
  assert.throws(() => convertQty(d(1), 'stock', 'recipe', { ...beans, recipeFactor: d(-1) }), /positive/);
});

test('sameUnit ignores case, spacing and a trailing dot', () => {
  assert.ok(sameUnit('kom', 'KOM'));
  assert.ok(sameUnit(' kom. ', 'kom'));
  assert.ok(!sameUnit('kom', 'kg'));
});

const known: KnownSupplierItem[] = [
  { id: 'si-1', itemId: 'mleko', code: 'MLK-1L', name: 'Mleko trajno 2,8% 1 l', unit: 'kom' },
  { id: 'si-2', itemId: 'kafa', code: 'ZP-ESP-1000', name: 'Espresso zrno 1 kg', unit: 'kom' },
];

test('mapLine reuses an exact supplier code seen before', () => {
  assert.deepEqual(mapLine({ code: 'MLK-1L', name: 'anything printed', unit: 'kg' }, known), { kind: 'mapped', supplierItemId: 'si-1', itemId: 'mleko' });
  assert.deepEqual(mapLine({ code: ' ZP-ESP-1000 ', name: '', unit: '' }, known), { kind: 'mapped', supplierItemId: 'si-2', itemId: 'kafa' });
});

test('mapLine falls back to name and unit only as a candidate', () => {
  assert.deepEqual(mapLine({ code: '', name: 'MLEKO  trajno 2,8% 1 l', unit: 'kom.' }, known), { kind: 'candidate', supplierItemId: 'si-1', itemId: 'mleko' });
  // A new code with a known name and unit is still only a candidate.
  assert.deepEqual(mapLine({ code: 'MLK-NEW', name: 'Mleko trajno 2,8% 1 l', unit: 'kom' }, known), { kind: 'candidate', supplierItemId: 'si-1', itemId: 'mleko' });
});

test('mapLine leaves unknown, differently packed or ambiguous lines unmapped', () => {
  assert.deepEqual(mapLine({ code: 'X-1', name: 'Šećer 1 kg', unit: 'kom' }, known), { kind: 'unmapped' });
  assert.deepEqual(mapLine({ code: '', name: 'Mleko trajno 2,8% 1 l', unit: 'pak' }, known), { kind: 'unmapped' });
  const twoItems = [...known, { id: 'si-3', itemId: 'mleko-bez-laktoze', code: 'MLK-BL', name: 'Mleko trajno 2,8% 1 l', unit: 'kom' }];
  assert.deepEqual(mapLine({ code: '', name: 'Mleko trajno 2,8% 1 l', unit: 'kom' }, twoItems), { kind: 'unmapped' });
  assert.deepEqual(mapLine({ code: '', name: 'Šećer', unit: 'kom' }, []), { kind: 'unmapped' });
});
