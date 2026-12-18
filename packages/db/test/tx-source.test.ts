// tx.ts sets the tenant only transaction-locally (plan E03, Risks): a
// session-level SET would leave app.org_id on a pooled connection for the
// next transaction, which then sees the previous tenant's rows. Checked on the
// source, so it needs no database.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

// The code only: comments explain what not to do and would match.
const code = readFileSync(new URL('../src/tx.ts', import.meta.url), 'utf8')
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/\/\/.*$/gm, '');

test('tx.ts sets app.org_id only with set_config(…, true)', () => {
  const calls = [...code.matchAll(/set_config\s*\(([^)]*)\)/gi)].map((m) => m[1] ?? '');
  assert.ok(calls.length > 0, 'tx.ts sets app.org_id through set_config');
  for (const args of calls) {
    assert.equal(args.split(',').at(-1)?.trim(), 'true', `set_config(${args}) must be transaction-local (is_local = true)`);
  }
});

test('tx.ts has no session-level SET or RESET', () => {
  // `set local …` is transaction-local; any other SET (or SET SESSION) and
  // RESET outlive the transaction on a pooled connection.
  assert.deepEqual([...code.matchAll(/\bset\s+(?!local\b)\S+/gi)].map((m) => m[0]), []);
  assert.deepEqual([...code.matchAll(/\breset\b/gi)].map((m) => m[0]), []);
});
