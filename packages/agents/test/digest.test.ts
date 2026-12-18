import { test } from 'node:test';
import assert from 'node:assert/strict';

import { digest } from '../src/index.js';

const items = new Map<string, unknown>([
  ['F-1', { id: 'F-1', headline: 'Milk price up', rise: 120 }],
  ['AP-07', { id: 'AP-07', status: 'held', atStake: 384 }],
]);

test('digest renders the reviewer prompt and the items', () => {
  const { system, user } = digest.render({ items });
  assert.match(system, /You are the reviewer of a café finance desk/);
  for (const part of ['INPUT', 'TASK', 'OUTPUT', 'RULES']) assert.ok(system.includes(part), part);
  assert.equal(user, `<items>\n${JSON.stringify([...items.values()], null, 1)}\n</items>`);
});

test('digest parses a recorded answer and rejects unknown ids and unsourced figures', () => {
  const answer = JSON.stringify({
    summary: 'Two issues need attention.',
    actions: [
      { itemIds: ['F-1'], action: 'Renegotiate the milk price', why: 'It rose by 120.' },
      { itemIds: ['X-9'], action: 'Do something', why: 'No reason.' },
      { itemIds: ['AP-07'], action: 'Ask for a credit note', why: 'About 999 at stake.' },
    ],
  });
  const parsed = digest.parse(answer, { items });
  assert.ok(parsed.ok);
  if (!parsed.ok) return;
  assert.deepEqual(parsed.value, {
    review: { summary: 'Two issues need attention.', actions: [{ itemIds: ['F-1'], action: 'Renegotiate the milk price', why: 'It rose by 120.' }] },
    rejected: [
      { item: 'Do something', reason: 'unknown item ids: X-9' },
      { item: 'Ask for a credit note', reason: 'figures not in cited items: 999' },
    ],
  });
  assert.equal(digest.parse('{"summary": 1}', { items }).ok, false);
});
