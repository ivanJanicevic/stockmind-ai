import { test } from 'node:test';
import assert from 'node:assert/strict';

import { minor } from '../../domain/src/money.js';
import { explainHold, MAX_EXPLANATION_CHARS } from '../src/index.js';

const input = {
  invoiceNo: 'F-OPT-2026-0931',
  supplier: 'Osvežavajuća Pića Trade d.o.o.',
  failedChecks: [{ name: 'price OPT-CC-025', detail: 'OPT-CC-025 invoiced at 79,00, agreed 72,00', impactRsd: minor(80640n) }],
};

test('explain_hold renders INPUT / TASK / OUTPUT / RULES and the failed checks with their amounts', () => {
  const { system, user } = explainHold.render(input);
  for (const part of ['INPUT', 'TASK', 'OUTPUT', 'RULES']) assert.ok(system.includes(part), part);
  assert.ok(user.includes('<invoice>') && user.includes('"invoiceNo": "F-OPT-2026-0931"'));
  assert.ok(user.includes('<failed_checks>') && user.includes('"impactRsd": 806.4'));
});

test('explain_hold parses an answer and accepts figures from the failed checks', () => {
  const raw = '```json\n{"text": "Dobavljač je za Coca-Colu naplatio 79,00 umesto dogovorenih 72,00, razlika je 806,40 RSD. Račun čeka ispravku.", "checks": ["price OPT-CC-025"]}\n```';
  const parsed = explainHold.parse(raw, input);
  assert.ok(parsed.ok);
  if (!parsed.ok) return;
  assert.deepEqual(parsed.value.checks, ['price OPT-CC-025']);
  assert.deepEqual(explainHold.verify!(parsed.value, input), []);
});

test('explain_hold rejects unsourced figures, checks that did not fail, and overlong text', () => {
  const ok = { text: 'Cena nije dogovorena.', checks: ['price OPT-CC-025'] };
  assert.deepEqual(explainHold.verify!({ ...ok, text: 'Razlika je 1.500,00 RSD.' }, input), ['unsourced figures 1.500,00']);
  assert.deepEqual(explainHold.verify!({ ...ok, checks: ['bank_account'] }, input), ['cites checks that did not fail: bank_account']);
  assert.deepEqual(explainHold.verify!({ ...ok, text: 'a'.repeat(MAX_EXPLANATION_CHARS + 1) }, input), [`longer than ${MAX_EXPLANATION_CHARS} characters`]);
});

test('explain_hold rejects an answer without text or without a cited check', () => {
  assert.equal(explainHold.parse('{"text": "", "checks": ["price OPT-CC-025"]}', input).ok, false);
  assert.equal(explainHold.parse('{"text": "Cena nije dogovorena.", "checks": []}', input).ok, false);
  assert.equal(explainHold.parse('{"text": "Cena nije dogovorena."}', input).ok, false);
  assert.equal(explainHold.parse('no answer', input).ok, false);
});
