// E10-T4: decide() and matchInvoice() under a company's decision policy, and
// the policy's validation. Pure: the 7 demo cases read by the recorded clerks
// (test/ideal.ts), as in test/ap.test.ts.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';

import { loadCases, loadMaster, loadPurchases, matchInputOf } from '../src/data/load.js';
import { blockingFailures, decide, decideOn, DEFAULT_POLICY, MATCH_DEFAULTS, matchInvoice, type ApCase, type Check, type Decision, type Policy } from '../packages/domain/src/ap.js';
import { minor, toMinor, ZERO } from '../packages/domain/src/money.js';
import { parsePolicy, policyProblems } from '../packages/domain/src/policy.js';
import { idealInvoice, idealNote } from './ideal.js';

const purchases = loadPurchases();
const master = loadMaster();

function desk(policy: Policy = DEFAULT_POLICY): Map<string, ApCase> {
  const cases = loadCases(readdirSync(new URL('../data/text/', import.meta.url)));
  for (const c of cases) {
    c.invoice = idealInvoice(c.invoiceText);
    c.note = idealNote(c.noteText);
    c.checks = matchInvoice({ ...matchInputOf(c, purchases, master), policy });
    c.done = true;
  }
  return new Map(cases.map((c) => [c.invoice!.invoiceNumber.value, c]));
}
const decisions = (policy: Policy, approvals: string[] = []) => Object.fromEntries([...desk(policy)].map(([no, c]) => [no, decide(c, policy, approvals)]));

// test/ap.test.ts 'payment decisions and human approval'.
const PINNED: Record<string, Decision> = {
  'F-ZP-2026-01184': 'needs_approval',
  'F-MD-2026-55271': 'held',
  'F-OPT-2026-0931': 'held',
  'F-ZP-2026-01197': 'held',
  'F-MD-2026-55302': 'ready',
  'F-OPT-2026-0988': 'held',
  'F-HS-2026-0412': 'held',
};

test('the default policy is the prototype’s: limit 50.000,00 RSD, the match defaults, nothing upgraded, and the pinned decisions', () => {
  assert.deepEqual(DEFAULT_POLICY, { approvalLimitRsd: toMinor(50_000), approvalBelowLimit: false, approvers: [], ...MATCH_DEFAULTS });
  assert.deepEqual(DEFAULT_POLICY.priceTolerance, { para: minor(1n) });
  assert.deepEqual(DEFAULT_POLICY.vatRounding, { scope: 'line', mode: 'half-up' }); // OQ-24 pending
  assert.deepEqual(decisions(DEFAULT_POLICY), PINNED);
});

test('the approval limit and approval below the limit only change ready / needs_approval', () => {
  const below = { ...DEFAULT_POLICY, approvalBelowLimit: true };
  assert.deepEqual(decisions(below), { ...PINNED, 'F-MD-2026-55302': 'needs_approval' });
  assert.deepEqual(decisions(below, ['F-MD-2026-55302']), { ...PINNED, 'F-MD-2026-55302': 'approved' });
  assert.deepEqual(decisions({ ...DEFAULT_POLICY, approvalLimitRsd: ZERO }), { ...PINNED, 'F-MD-2026-55302': 'needs_approval' });
  assert.deepEqual(decisions({ ...DEFAULT_POLICY, approvalLimitRsd: toMinor(1_000_000) }), { ...PINNED, 'F-ZP-2026-01184': 'ready' });
  // An approval below the limit, with approval not required, is not needed.
  assert.deepEqual(decisions(DEFAULT_POLICY, ['F-MD-2026-55302']), PINNED);
});

test('a warning the policy upgrades holds the invoice; a blocking check stays blocking', () => {
  const strict = { ...DEFAULT_POLICY, blockingWarnings: ['short_expiry' as const] };
  const c = desk(strict).get('F-MD-2026-55271')!;
  const warning = c.checks.find((x) => x.name === 'short_expiry MD-SL-0500')!;
  assert.equal(warning.blocking, true);
  const holds = blockingFailures(c).map((x) => x.name);
  assert.ok(holds.includes('expired MD-MB-1000') && holds.includes('short_expiry MD-SL-0500'), holds.join(', '));
  assert.equal(desk(DEFAULT_POLICY).get('F-MD-2026-55271')!.checks.find((x) => x.name === 'short_expiry MD-SL-0500')!.blocking, false);
  // Upgrading never touches checks that are already blocking or that passed.
  const before = desk(DEFAULT_POLICY);
  for (const [no, d] of desk(strict)) {
    const base = before.get(no)!.checks;
    d.checks.forEach((x, i) => assert.ok(x.blocking || !base[i]!.blocking, `${no} ${x.name} lost its blocking flag`));
  }
});

test('the short-expiry window comes from the policy', () => {
  const names = (days: number) => desk({ ...DEFAULT_POLICY, shortExpiryDays: days }).get('F-MD-2026-55271')!.checks.map((x) => x.name);
  assert.ok(names(3).includes('short_expiry MD-SL-0500')); // expires 3 days after delivery
  assert.ok(!names(2).includes('short_expiry MD-SL-0500'));
});

test('the price tolerance is { para } or { pct } of the agreed price', () => {
  // F-OPT-2026-0931: OPT-CC-025 invoiced 79,00, agreed 72,00 (a difference of 700 para, 9,72 %).
  const held = (priceTolerance: Policy['priceTolerance']) => desk({ ...DEFAULT_POLICY, priceTolerance }).get('F-OPT-2026-0931')!.checks.some((x) => x.name === 'price OPT-CC-025' && !x.ok);
  assert.equal(held({ para: minor(700n) }), true);
  assert.equal(held({ para: minor(701n) }), false);
  assert.equal(held({ pct: 9 }), true);
  assert.equal(held({ pct: 10 }), false);
});

// The E10 acceptance property: whatever the policy and the approvals, a case
// with a failed blocking check, an agent error or a missing reading is held.
test('an approval never releases a held case, for every policy combination', () => {
  const cases = desk();
  const clean = cases.get('F-ZP-2026-01184')!; // passes every check, above the default limit
  const failing: Check = { name: 'quantity X', ok: false, blocking: true, detail: 'x', impactRsd: toMinor(1), sources: clean.checks[0]!.sources };
  const heldCases: ApCase[] = [
    cases.get('F-ZP-2026-01197')!,
    { ...clean, checks: [...clean.checks, failing] },
    { ...clean, errors: ['Invoice Clerk timed out'] },
    { ...clean, invoice: undefined } as unknown as ApCase,
    { ...clean, note: undefined } as unknown as ApCase,
  ];
  const limits = [ZERO, minor(1n), toMinor(50_000), minor(10n ** 15n)];
  let combinations = 0;
  for (const c of heldCases) {
    const ids = [c.id, ...(c.invoice ? [c.invoice.invoiceNumber.value] : [])];
    const approvalSets = [[], [c.id], ids, ['SOMETHING-ELSE'], ids.map((x) => x.toUpperCase())];
    for (const approvalLimitRsd of limits) {
      for (const approvalBelowLimit of [false, true]) {
        for (const approvals of approvalSets) {
          const policy = { ...DEFAULT_POLICY, approvalLimitRsd, approvalBelowLimit };
          assert.equal(decide(c, policy, approvals), 'held');
          for (const amount of [null, ZERO, toMinor(1), minor(10n ** 16n)]) {
            if (c.checks.some((x) => !x.ok && x.blocking) || amount === null) assert.equal(decideOn(c.checks, amount, policy, true), 'held');
          }
          combinations += 1;
        }
      }
    }
  }
  assert.equal(combinations, 5 * 4 * 2 * 5);
});

test('parsePolicy accepts the current shape and returns a fresh copy', () => {
  const p = parsePolicy(DEFAULT_POLICY);
  assert.deepEqual(p, DEFAULT_POLICY);
  assert.notEqual(p, DEFAULT_POLICY);
  assert.notEqual(p.approvers, DEFAULT_POLICY.approvers);
  const custom: Policy = {
    ...DEFAULT_POLICY,
    approvalBelowLimit: true,
    approvers: ['00000000-0000-4000-8000-000000000001'],
    priceTolerance: { pct: 2.5 },
    blockingWarnings: ['short_expiry', 'not_invoiced'],
    vatRounding: { scope: 'document', mode: 'half-even' },
  };
  assert.deepEqual(parsePolicy(custom), custom);
  assert.deepEqual(policyProblems(custom), []);
});

test('parsePolicy reads the E10-T1 snapshot shape as the equivalent policy', () => {
  const legacy = { approvalLimitRsd: toMinor(50_000), shortExpiryDays: 7, priceTolerancePara: minor(1n), amountTolerancePara: minor(1n), vatRounding: { scope: 'line', mode: 'half-up' } };
  assert.deepEqual(parsePolicy(legacy), DEFAULT_POLICY);
  assert.deepEqual(parsePolicy({ ...legacy, priceTolerancePct: 2 }).priceTolerance, { pct: 2 });
});

test('parsePolicy rejects invalid policies with every problem', () => {
  const bad = (change: Record<string, unknown>, problem: RegExp) => {
    const p = { ...DEFAULT_POLICY, ...change };
    assert.ok(policyProblems(p).some((x) => problem.test(x)), `${JSON.stringify(Object.keys(change))}: ${policyProblems(p).join('; ')}`);
    assert.throws(() => parsePolicy(p), problem);
  };
  bad({ approvalLimitRsd: 50_000 }, /approvalLimitRsd/);
  bad({ approvalLimitRsd: minor(-1n) }, /approvalLimitRsd/);
  bad({ approvalBelowLimit: 'yes' }, /approvalBelowLimit/);
  bad({ approvers: ['owner'] }, /approvers must be a list of user ids/);
  bad({ approvers: ['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000001'] }, /more than once/);
  bad({ shortExpiryDays: 1.5 }, /shortExpiryDays/);
  bad({ shortExpiryDays: -1 }, /shortExpiryDays/);
  bad({ priceTolerance: { pct: 150 } }, /priceTolerance/);
  bad({ priceTolerance: { pct: -1 } }, /priceTolerance/);
  bad({ priceTolerance: { para: 1 } }, /priceTolerance/);
  bad({ priceTolerance: { para: minor(1n), pct: 1 } }, /priceTolerance/);
  bad({ amountTolerancePara: minor(-1n) }, /amountTolerancePara/);
  bad({ vatRounding: { scope: 'invoice', mode: 'half-up' } }, /vatRounding/);
  // Only warnings can be made blocking; a blocking check can't be listed (or downgraded).
  bad({ blockingWarnings: ['expired'] }, /blockingWarnings/);
  bad({ blockingWarnings: ['short_expiry', 'short_expiry'] }, /more than once/);
  bad({ priceTolerancePara: minor(1n) }, /unknown fields: priceTolerancePara/);
  const { approvers: _a, ...missing } = DEFAULT_POLICY;
  assert.match(policyProblems(missing).join('; '), /missing fields: approvers/);
  assert.deepEqual(policyProblems(null), ['the policy is not an object']);
});
