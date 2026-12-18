import { test } from 'node:test';
import assert from 'node:assert/strict';

import { TASKS } from '../src/index.js';

// Strict mode: every object lists all its properties as required, allows no
// others, and nothing is nullable.
function strictProblems(schema: unknown, path = '$'): string[] {
  if (typeof schema !== 'object' || schema === null) return [];
  const s = schema as Record<string, unknown>;
  const problems: string[] = [];
  if (Array.isArray(s.type) || s.type === 'null' || s.nullable) problems.push(`${path} is nullable`);
  if (s.type === 'object') {
    const props = (s.properties ?? {}) as Record<string, unknown>;
    if (s.additionalProperties !== false) problems.push(`${path} allows additional properties`);
    const required = new Set(s.required as string[]);
    for (const key of Object.keys(props)) {
      if (!required.has(key)) problems.push(`${path}.${key} is not required`);
      problems.push(...strictProblems(props[key], `${path}.${key}`));
    }
  }
  if (s.type === 'array') problems.push(...strictProblems(s.items, `${path}[]`));
  return problems;
}

test('the registry has every task under its own name, versioned', () => {
  assert.deepEqual(Object.keys(TASKS).sort(), [
    'analyst_margin',
    'analyst_sales',
    'analyst_stock',
    'digest',
    'draft_claim',
    'explain_hold',
    'extract_invoice',
    'extract_note',
    'extract_price_list',
    'map_items',
    'planner',
  ]);
  for (const [key, task] of Object.entries(TASKS)) {
    assert.equal(task.name, key);
    assert.match(task.version, new RegExp(`^${key}@\\d+$`));
  }
});

test('every task schema is strict', () => {
  for (const task of Object.values(TASKS)) assert.deepEqual(strictProblems(task.schema), [], task.name);
});
