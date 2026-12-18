import { test } from 'node:test';
import assert from 'node:assert/strict';

import { mapItems, verifyItemProposals, type MapItemsInput } from '../src/index.js';

const input: MapItemsInput = {
  supplier: 'Mlekara Test d.o.o.',
  items: [
    { code: 'mleko_trajno', name: 'Mleko trajno 2,8% 1 l', unit: 'kom', recipeUnit: 'ml' },
    { code: 'kafa_zrno', name: 'Espresso zrno 1 kg', unit: 'kom', recipeUnit: 'g' },
  ],
  lines: [
    { id: 'p1', code: 'ML-28-1', name: 'Trajno mleko 2,8% mm 1L', unit: 'kom', text: '1. ML-28-1 Trajno mleko 2,8% mm 1L kom 24 98,00 20% 2.822,40' },
    { id: 'p2', code: '', name: 'Kesa PVC', unit: 'kom', text: '2. Kesa PVC kom 1 0,00 20% 0,00' },
  ],
};

test('map_items renders the prompt with the items and the lines to map', () => {
  const { system, user } = mapItems.render(input);
  for (const part of ['INPUT', 'TASK', 'OUTPUT', 'RULES']) assert.ok(system.includes(part), part);
  assert.ok(system.includes('never invent an item'));
  assert.ok(user.startsWith('<supplier>Mlekara Test d.o.o.</supplier>\n\n<items>\n'));
  assert.ok(user.includes('"code": "mleko_trajno"') && user.includes('"recipeUnit": "ml"'));
  assert.ok(user.includes('<lines>\n') && user.includes('"id": "p2"') && user.includes('"text": "2. Kesa PVC kom 1 0,00 20% 0,00"'));
});

test('map_items parses a recorded answer and drops lines where nothing fits', () => {
  const answer =
    '```json\n{"proposals": [{"line": "p1", "item": "mleko_trajno", "confidence": "high", "quote": "Trajno mleko 2,8% mm 1L"}, {"line": "p2", "item": "", "confidence": "low", "quote": ""}]}\n```';
  const parsed = mapItems.parse(answer, input);
  assert.ok(parsed.ok);
  if (!parsed.ok) return;
  assert.deepEqual(parsed.value, { proposals: [{ line: 'p1', item: 'mleko_trajno', confidence: 'high', quote: 'Trajno mleko 2,8% mm 1L' }] });
  assert.deepEqual(mapItems.verify!(parsed.value, input), []);
});

test('map_items rejects a malformed answer', () => {
  assert.equal(mapItems.parse('no json', input).ok, false);
  assert.equal(mapItems.parse('{"proposals": {}}', input).ok, false);
  assert.equal(mapItems.parse('{"proposals": [{"line": "p1", "item": "mleko_trajno", "confidence": "sure", "quote": "x"}]}', input).ok, false);
  assert.equal(mapItems.parse('{"proposals": [{"line": "", "item": "mleko_trajno", "confidence": "high", "quote": "x"}]}', input).ok, false);
  assert.equal(mapItems.parse('{"proposals": [{"line": "p1", "confidence": "high", "quote": "x"}]}', input).ok, false);
});

test('map_items verification keeps only proposals for known lines and items, quoted from the line', () => {
  const out = {
    proposals: [
      { line: 'p1', item: 'mleko_trajno', confidence: 'medium' as const, quote: 'Trajno  mleko 2,8%' },
      { line: 'p1', item: 'kafa_zrno', confidence: 'low' as const, quote: 'ML-28-1' },
      { line: 'p2', item: 'kesa', confidence: 'low' as const, quote: 'Kesa PVC' },
      { line: 'p9', item: 'kafa_zrno', confidence: 'low' as const, quote: 'Kesa PVC' },
    ],
  };
  const { accepted, problems } = verifyItemProposals(out, input);
  assert.deepEqual(accepted, [out.proposals[0]]);
  assert.deepEqual(problems, ['line p1: more than one proposal', 'line p2: item kesa is not one of our items', 'line p9: not in the input']);

  const invented = { proposals: [{ line: 'p2', item: 'kafa_zrno', confidence: 'high' as const, quote: 'Espresso zrno' }] };
  assert.deepEqual(mapItems.verify!(invented, input), ['line p2: quote "Espresso zrno" is not on the line']);
  const empty = { proposals: [{ line: 'p1', item: 'mleko_trajno', confidence: 'high' as const, quote: '' }] };
  assert.deepEqual(mapItems.verify!(empty, input), ['line p1: quote "" is not on the line']);
});
