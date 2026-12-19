// The month-end checklist rules and the close / reopen rules (E11-T5), pure.
// The database side (the demo tenant, the lock triggers) is tested in
// apps/api/test/monthEnd.test.ts.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { Actor, Resource } from '../src/access.js';
import type { MissingCounterpart } from '../src/apChecks.js';
import { minor } from '../src/money.js';
import { buildChecklist, canClose, canReopen, closeRefusal, defaultPeriod, inChecklist, isPeriod, periodBounds, shiftPeriod, type CaseFact, type ChecklistItem, type ItemKind, type MonthEndFacts } from '../src/monthEnd.js';

const caseFact = (id: string, o: Partial<CaseFact> = {}): CaseFact => ({
  id,
  version: 1,
  state: 'held',
  number: `F-${id}`,
  supplier: 'Dobavljač',
  date: '2026-11-10',
  dueDate: '2026-11-25',
  amount: minor(100_00n),
  receiptId: null,
  ...o,
});

const facts = (o: Partial<MonthEndFacts> = {}): MonthEndFacts => ({
  period: '2026-11',
  asOf: '2026-12-02',
  locked: [],
  cases: [],
  missing: [],
  receiptsWithoutPhoto: [],
  pendingAccounts: [],
  ...o,
});

const itemOf = (items: ChecklistItem[], kind: ItemKind) => items.find((i) => i.kind === kind)!;
const ids = (items: ChecklistItem[], kind: ItemKind) => itemOf(items, kind).entries.map((e) => e.caseId ?? e.receiptId ?? e.supplierId);

describe('periods', () => {
  test('bounds, shifts and the default month', () => {
    assert.deepEqual(periodBounds('2026-02'), { from: '2026-02-01', to: '2026-02-28' });
    assert.deepEqual(periodBounds('2028-02'), { from: '2028-02-01', to: '2028-02-29' });
    assert.deepEqual(periodBounds('2026-12'), { from: '2026-12-01', to: '2026-12-31' });
    assert.equal(shiftPeriod('2026-01', -1), '2025-12');
    assert.equal(shiftPeriod('2026-12', 1), '2027-01');
    assert.equal(defaultPeriod('2026-12-19'), '2026-11');
    assert.equal(isPeriod('2026-11'), true);
    assert.equal(isPeriod('2026-13'), false);
    assert.equal(isPeriod('2026-1'), false);
  });

  test('what a month lists: its own dates, undated cases, and open earlier months', () => {
    assert.deepEqual(inChecklist('2026-11-30', '2026-11', []), { listed: true, carriedOver: false });
    assert.deepEqual(inChecklist(null, '2026-11', []), { listed: true, carriedOver: false });
    assert.deepEqual(inChecklist('2026-10-31', '2026-11', []), { listed: true, carriedOver: true });
    assert.deepEqual(inChecklist('2026-10-31', '2026-11', ['2026-10']), { listed: false, carriedOver: false });
    assert.deepEqual(inChecklist('2026-12-01', '2026-11', []), { listed: false, carriedOver: false });
  });
});

describe('buildChecklist', () => {
  test('cases go to their item by state, and each entry links to its case with a source', () => {
    const c = buildChecklist(
      facts({
        cases: [
          caseFact('h1'),
          caseFact('m1', { state: 'matching' }),
          caseFact('a1', { state: 'needs_approval' }),
          caseFact('r1', { state: 'ready', dueDate: '2026-11-30' }),
          caseFact('r2', { state: 'approved', dueDate: '2026-12-15' }),
          caseFact('w1', { state: 'awaiting_receipt' }),
        ],
      })
    );
    assert.deepEqual(ids(c.items, 'held'), ['h1']);
    assert.deepEqual(ids(c.items, 'undecided').sort(), ['a1', 'm1']);
    assert.deepEqual(ids(c.items, 'unpaid_due'), ['r1']);
    assert.deepEqual(ids(c.items, 'unpaid_not_due'), ['r2']);
    const open = itemOf(c.items, 'open_cases');
    assert.equal(open.count, 6);
    assert.deepEqual(open.byState, { held: 1, matching: 1, needs_approval: 1, ready: 1, approved: 1, awaiting_receipt: 1 });
    assert.equal(open.severity, 'info');
    assert.deepEqual(itemOf(c.items, 'held').entries[0]!.sources, [{ locator: { kind: 'row', table: 'ap_case', id: 'h1', version: 1 } }]);
    // held 1 + undecided 2 + unpaid_due 1
    assert.equal(c.blockers, 4);
    assert.deepEqual([c.from, c.to], ['2026-11-01', '2026-11-30']);
  });

  test('an earlier open month carries over; a closed month and a later month do not', () => {
    const c = buildChecklist(
      facts({
        period: '2026-12',
        locked: ['2026-10'],
        cases: [caseFact('nov', { date: '2026-11-20' }), caseFact('oct', { date: '2026-10-20' }), caseFact('jan', { date: '2027-01-02' }), caseFact('dec', { date: '2026-12-01' })],
      })
    );
    const held = itemOf(c.items, 'held').entries;
    assert.deepEqual(
      held.map((e) => [e.caseId, e.carriedOver]),
      [
        ['nov', true],
        ['dec', false],
      ]
    );
  });

  test('missing documents: a receipt links to its waiting case, a register invoice has only its sources', () => {
    const fileRef = { documentId: 'register-doc', locator: { kind: 'line' as const, n: 12 } };
    const missing: MissingCounterpart[] = [
      { kind: 'receipt', check: 'missing_invoice', number: 'OT-1', supplier: 'S', date: '2026-11-03', amount: null, days: 29, sources: [{ locator: { kind: 'row', table: 'receipt', id: 'rc1' } }] },
      { kind: 'register', check: 'missing_invoice', number: 'R-47/2026', supplier: 'Pekara', date: '2026-11-26', amount: minor(8668_00n), days: 6, sources: [fileRef] },
      { kind: 'invoice', check: 'missing_receipt', number: 'F-9', supplier: 'S', date: '2026-11-05', amount: minor(10_00n), days: 27, sources: [{ locator: { kind: 'row', table: 'ap_case', id: 'c9', version: 1 } }] },
      { kind: 'register', check: 'missing_invoice', number: 'F-ZP-2026-01262', supplier: 'Zrno', date: '2026-12-10', amount: minor(44040_00n), days: 0, sources: [fileRef] },
    ];
    const c = buildChecklist(facts({ missing, cases: [caseFact('wait', { state: 'awaiting_invoice', receiptId: 'rc1', number: 'OT-1', amount: null })] }));
    const invoices = itemOf(c.items, 'missing_invoice').entries;
    assert.deepEqual(
      invoices.map((e) => [e.number, e.caseId, e.receiptId]),
      [
        ['OT-1', 'wait', 'rc1'],
        ['R-47/2026', null, null],
      ],
      'the December register invoice is not in November'
    );
    assert.deepEqual(invoices[1]!.sources, [fileRef]);
    assert.deepEqual(ids(c.items, 'missing_receipt'), ['c9']);
    assert.equal(c.blockers, 3);
  });

  test('receipts with no photo and pending accounts are listed; SEF is a seam that counts nothing', () => {
    const c = buildChecklist(
      facts({
        receiptsWithoutPhoto: [{ id: 'rc2', number: 'OT-2', supplier: 'S', date: '2026-11-04' }],
        pendingAccounts: [{ id: 'acc1', supplierId: 'sup1', supplier: 'S', account: '160-0000000000808-12', since: '2026-12-01' }],
      })
    );
    assert.deepEqual(ids(c.items, 'receipts_without_photo'), ['rc2']);
    assert.deepEqual(ids(c.items, 'pending_accounts'), ['sup1']);
    assert.equal(itemOf(c.items, 'pending_accounts').severity, 'warning');
    const sef = itemOf(c.items, 'sef_without_action');
    assert.deepEqual([sef.available, sef.pendingTask, sef.count], [false, 'E08', 0]);
    assert.equal(c.blockers, 1, 'only the receipt: a warning is not a blocker');
  });
});

describe('closing and reopening', () => {
  test('a month closes after it ends; open blockers need a reason; a closed month cannot close again', () => {
    const base = { period: '2026-11', today: '2026-12-01', locked: [], blockers: 0, reason: null };
    assert.equal(closeRefusal(base), null);
    assert.equal(closeRefusal({ ...base, today: '2026-11-30' }), 'period_not_ended');
    assert.equal(closeRefusal({ ...base, locked: ['2026-11'] }), 'already_closed');
    assert.equal(closeRefusal({ ...base, blockers: 3 }), 'reason_required');
    assert.equal(closeRefusal({ ...base, blockers: 3, reason: '  ' }), 'reason_required');
    assert.equal(closeRefusal({ ...base, blockers: 3, reason: 'R-47 comes in January, agreed with the owner' }), null);
  });

  test('a bookkeeper closes an assigned company; only an agency admin reopens', () => {
    const resource: Resource = { orgId: 'org', companyId: 'co' };
    const actor = (o: Partial<Actor>): Actor => ({ userId: 'u', orgId: 'org', orgRole: null, assignedCompanyIds: [], companyRoles: {}, locationRoles: {}, ...o });
    const admin = actor({ orgRole: 'agency_admin' });
    const bookkeeper = actor({ orgRole: 'bookkeeper', assignedCompanyIds: ['co'] });
    const owner = actor({ companyRoles: { co: 'client_owner' } });
    assert.deepEqual([canClose(admin, resource), canReopen(admin, resource)], [true, true]);
    assert.deepEqual([canClose(bookkeeper, resource), canReopen(bookkeeper, resource)], [true, false]);
    assert.deepEqual([canClose(owner, resource), canReopen(owner, resource)], [false, false]);
    assert.equal(canReopen(admin, { orgId: 'other', companyId: 'co' }), false);
  });
});
