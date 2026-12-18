import { test } from 'node:test';
import assert from 'node:assert/strict';

import { analystMargin, analystSales, analystStock, planner } from '../src/index.js';

const rows = [
  { id: 'ROW-1', item: 'Mleko 1 l', oversold: true, shortfall: 140 },
  { id: 'ROW-2', item: 'Kafa 1 kg', flagged: false },
];

const answer = JSON.stringify({
  findings: [
    { id: 'ROW-1', severity: 'high', headline: 'Mleko 1 l oversold by 140', explanation: 'More sold than delivered.', action: 'Count the milk.' },
    { id: 'ROW-9', severity: 'low', headline: 'Unknown row', explanation: '', action: 'Check.' },
    { id: 'ROW-1', severity: 'medium', headline: 'Lost 999 litres', explanation: '', action: 'Check.' },
  ],
});

const expected = {
  // The rows cite no sources, so neither do the findings.
  accepted: [{ id: 'ROW-1', severity: 'high', headline: 'Mleko 1 l oversold by 140', explanation: 'More sold than delivered.', action: 'Count the milk.', sources: [] }],
  rejected: [
    { item: 'ROW-9: Unknown row', reason: 'cites unknown row id "ROW-9"' },
    { item: 'ROW-1: Lost 999 litres', reason: 'figures not in row ROW-1: 999' },
  ],
};

const cases = [
  { task: analystStock, role: 'You are the stock analyst' },
  { task: analystSales, role: 'You are the sales analyst' },
  { task: analystMargin, role: 'You are the margin and cost analyst' },
  { task: planner, role: 'You are the inventory planner' },
];

for (const { task, role } of cases) {
  test(`${task.name} renders its prompt and the rows`, () => {
    const { system, user } = task.render({ rows });
    assert.ok(system.includes(role));
    for (const part of ['INPUT', 'TASK', 'OUTPUT', 'RULES']) assert.ok(system.includes(part), part);
    assert.equal(user, `<rows>\n${JSON.stringify(rows, null, 1)}\n</rows>`);
  });

  test(`${task.name} parses a recorded answer and rejects unknown rows and unsourced figures`, () => {
    const parsed = task.parse(answer, { rows });
    assert.ok(parsed.ok);
    if (parsed.ok) assert.deepEqual(parsed.value, expected);
    assert.equal(task.parse('no json here', { rows }).ok, false);
  });
}

test('the planner keeps its planning rules', () => {
  const { system } = planner.render({ rows });
  assert.ok(system.includes('Stock is a book estimate'));
  assert.ok(system.includes('There is no promotion history'));
  assert.ok(system.includes('synthetic planning file'));
});
