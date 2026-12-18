import { test } from 'node:test';
import assert from 'node:assert/strict';

import { draftClaim } from '../src/index.js';

const input = {
  signature: 'Računovodstvo, Kafe Test',
  invoiceText: 'Račun broj: R-2026-1\n1. OPT-CC-025 Coca-Cola 0,25 l staklo 96 kom 79,00 0% 20 9.100,80',
  noteText: 'OTPREMNICA br. OPT-2026-11-0931\n1 OPT-CC-025 Coca-Cola 0,25 l staklo kom 96',
  failedChecks: [{ name: 'price', detail: 'OPT-CC-025 invoiced at 79,00, agreed 75,00', atStake: 384 }],
  supplier: { naziv: 'Osvežavajuća Pića Trade d.o.o.', email: 'prodaja@primer.rs' },
};

test('draft_claim renders the prompt signed with the tenant signature', () => {
  const { system, user } = draftClaim.render(input);
  for (const part of ['INPUT', 'TASK', 'OUTPUT', 'RULES']) assert.ok(system.includes(part), part);
  assert.ok(system.includes('signed "Računovodstvo, Kafe Test"'));
  assert.ok(user.startsWith(`<invoice>\n${input.invoiceText}\n</invoice>\n\n<delivery_note>\n${input.noteText}\n</delivery_note>`));
  assert.ok(user.includes('<failed_checks>') && user.includes('"atStake": 384'));
  assert.ok(user.includes('<supplier>') && user.includes('"email": "prodaja@primer.rs"'));
});

test('draft_claim parses a recorded answer and rejects unsourced figures', () => {
  const answer = '{"subject": "Reklamacija R-2026-1", "body": "Cena 79,00 umesto 75,00, razlika 384,00 RSD. Računovodstvo, Kafe Test"}';
  const parsed = draftClaim.parse(answer, input);
  assert.ok(parsed.ok);
  if (!parsed.ok) return;
  assert.deepEqual(parsed.value, { subject: 'Reklamacija R-2026-1', body: 'Cena 79,00 umesto 75,00, razlika 384,00 RSD. Računovodstvo, Kafe Test' });
  assert.deepEqual(draftClaim.verify!(parsed.value, input), []);

  const invented = { ...parsed.value, body: 'Razlika 500,00 RSD.' };
  assert.deepEqual(draftClaim.verify!(invented, input), ['unsourced figures 500,00']);
  assert.equal(draftClaim.parse('{"subject": ""}', input).ok, false);
});
