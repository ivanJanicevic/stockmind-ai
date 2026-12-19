// The can() policy (E04-T2), table-driven: every role × action × scope
// position has its expected answer written out here, independent of the
// table in src/access.ts. Then the separation-of-duties rules, the
// per-company settings and deny-by-default.

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { ACTIONS, can, covers, parseAccessSettings, ROLES, type Action, type Actor, type Resource, type Role } from '../src/access.js';

const ORG = 'org-a';
const OTHER_ORG = 'org-b';
const COMPANY = 'company-1'; // the actor's company (assigned, or a membership)
const OTHER_COMPANY = 'company-2'; // same org, not the actor's
const LOCATION = 'location-1'; // of COMPANY, the receiver's
const OTHER_LOCATION = 'location-2'; // of COMPANY, not the receiver's
const OTHER_COMPANY_LOCATION = 'location-3'; // of OTHER_COMPANY
const ME = 'user-me';
const SOMEONE = 'user-someone';

type Position = 'org' | 'company' | 'location' | 'otherLocation' | 'otherCompany' | 'otherCompanyLocation' | 'otherOrg';
const POSITIONS: Position[] = ['org', 'company', 'location', 'otherLocation', 'otherCompany', 'otherCompanyLocation', 'otherOrg'];

const where: Record<Position, Pick<Resource, 'orgId' | 'companyId' | 'locationId'>> = {
  org: { orgId: ORG },
  company: { orgId: ORG, companyId: COMPANY },
  location: { orgId: ORG, companyId: COMPANY, locationId: LOCATION },
  otherLocation: { orgId: ORG, companyId: COMPANY, locationId: OTHER_LOCATION },
  otherCompany: { orgId: ORG, companyId: OTHER_COMPANY },
  otherCompanyLocation: { orgId: ORG, companyId: OTHER_COMPANY, locationId: OTHER_COMPANY_LOCATION },
  otherOrg: { orgId: OTHER_ORG, companyId: COMPANY, locationId: LOCATION },
};

const none = { orgRole: null, assignedCompanyIds: [], companyRoles: {}, locationRoles: {} };
const actors: Record<Role, Actor> = {
  agency_admin: { userId: ME, orgId: ORG, ...none, orgRole: 'agency_admin' },
  bookkeeper: { userId: ME, orgId: ORG, ...none, orgRole: 'bookkeeper', assignedCompanyIds: [COMPANY] },
  client_owner: { userId: ME, orgId: ORG, ...none, companyRoles: { [COMPANY]: 'client_owner' } },
  client_approver: { userId: ME, orgId: ORG, ...none, companyRoles: { [COMPANY]: 'client_approver' } },
  client_viewer: { userId: ME, orgId: ORG, ...none, companyRoles: { [COMPANY]: 'client_viewer' } },
  receiver: { userId: ME, orgId: ORG, ...none, locationRoles: { [LOCATION]: 'receiver' } },
};

// Where each role's scope reaches.
const SCOPE: Record<Role, Position[]> = {
  agency_admin: ['org', 'company', 'location', 'otherLocation', 'otherCompany', 'otherCompanyLocation'],
  bookkeeper: ['company', 'location', 'otherLocation'],
  client_owner: ['company', 'location', 'otherLocation'],
  client_approver: ['company', 'location', 'otherLocation'],
  client_viewer: ['company', 'location', 'otherLocation'],
  receiver: ['location'],
};

// The expected answer inside the role's scope. user.invite is tested below
// with each invited role; the SEF decisions of an owner depend on a setting
// (off here, the default).
const Y = true;
const N = false;
//                                   admin bookk owner apprv viewr recvr
const EXPECTED: Record<Exclude<Action, 'user.invite'>, [boolean, boolean, boolean, boolean, boolean, boolean]> = {
  'case.view':                      [Y,    Y,    Y,    Y,    Y,    N],
  'case.accept_in_sef':             [Y,    Y,    N,    N,    N,    N],
  'case.reject_in_sef':             [Y,    Y,    N,    N,    N,    N],
  'claim.send':                     [Y,    Y,    N,    N,    N,    N],
  'approval.decide':                [N,    N,    Y,    Y,    N,    N],
  'receipt.create':                 [Y,    Y,    Y,    N,    N,    Y],
  'receipt.confirm':                [Y,    Y,    Y,    N,    N,    Y],
  'receipt.adjust':                 [Y,    Y,    Y,    N,    N,    N],
  'supplier.edit':                  [Y,    Y,    N,    N,    N,    N],
  'bank_account.confirm':           [Y,    Y,    Y,    N,    N,    N],
  'price_list.edit':                [Y,    Y,    Y,    N,    N,    N],
  'payment_batch.create':           [Y,    Y,    N,    N,    N,    N],
  'payment_batch.export':           [Y,    Y,    N,    N,    N,    N],
  'period.close':                   [Y,    Y,    N,    N,    N,    N],
  'company.settings':               [Y,    Y,    N,    N,    N,    N],
};
const COLUMN: Record<Role, number> = { agency_admin: 0, bookkeeper: 1, client_owner: 2, client_approver: 3, client_viewer: 4, receiver: 5 };

// Neutral separation-of-duties facts: someone else confirmed the receipt and
// the accounts.
const neutral = { confirmedBy: SOMEONE, bankAccountsConfirmedBy: [SOMEONE] };

describe('can(): every role × action × scope', () => {
  test('the table covers every action', () => {
    assert.deepEqual([...Object.keys(EXPECTED), 'user.invite'].sort(), [...ACTIONS].sort());
  });

  for (const role of ROLES) {
    for (const action of ACTIONS) {
      if (action === 'user.invite') continue;
      test(`${role} ${action}`, () => {
        for (const position of POSITIONS) {
          const expected = EXPECTED[action][COLUMN[role]]! && SCOPE[role].includes(position);
          assert.equal(can(actors[role], action, { ...where[position], ...neutral }), expected, `${role} ${action} at ${position}`);
        }
      });
    }
  }

  test('covers() is exactly the scope', () => {
    for (const role of ROLES) {
      for (const position of POSITIONS) assert.equal(covers(actors[role], where[position]), SCOPE[role].includes(position), `${role} at ${position}`);
    }
  });
});

describe('can(): user.invite, by invited role and scope', () => {
  // Where each inviter may invite each role. The resource sits at the invited
  // role's own scope: the org for agency roles, a company for client roles, a
  // location for receivers; anywhere else the answer is no.
  const INVITES: Record<Role, Partial<Record<Role, Position[]>>> = {
    agency_admin: {
      agency_admin: ['org'],
      bookkeeper: ['org'],
      client_owner: ['company', 'otherCompany'],
      client_approver: ['company', 'otherCompany'],
      client_viewer: ['company', 'otherCompany'],
      receiver: ['location', 'otherLocation', 'otherCompanyLocation'],
    },
    bookkeeper: { client_owner: ['company'], client_approver: ['company'], client_viewer: ['company'], receiver: ['location', 'otherLocation'] },
    client_owner: { receiver: ['location', 'otherLocation'] },
    client_approver: {},
    client_viewer: {},
    receiver: {},
  };

  for (const inviter of ROLES) {
    test(`${inviter} invites`, () => {
      for (const invited of ROLES) {
        for (const position of POSITIONS) {
          const expected = (INVITES[inviter][invited] ?? []).includes(position);
          assert.equal(can(actors[inviter], 'user.invite', { ...where[position], invitedRole: invited }), expected, `${inviter} invites ${invited} at ${position}`);
        }
      }
    });
  }

  test('without an invited role: denied', () => {
    assert.equal(can(actors.agency_admin, 'user.invite', where.org), false);
  });
});

describe('can(): separation of duties', () => {
  test('the person who confirmed a receipt may not adjust it', () => {
    for (const role of ['agency_admin', 'bookkeeper', 'client_owner'] as const) {
      assert.equal(can(actors[role], 'receipt.adjust', { ...where.location, confirmedBy: SOMEONE }), true, role);
      assert.equal(can(actors[role], 'receipt.adjust', { ...where.location, confirmedBy: ME }), false, role);
      assert.equal(can(actors[role], 'receipt.adjust', { ...where.location }), false, `${role}, confirmer unknown`);
      assert.equal(can(actors[role], 'receipt.adjust', { ...where.location, confirmedBy: null }), false, `${role}, not confirmed`);
    }
  });

  test('confirming a bank account and exporting a batch paying it: only if the company allows it', () => {
    for (const role of ['agency_admin', 'bookkeeper'] as const) {
      const r = where.company;
      assert.equal(can(actors[role], 'payment_batch.export', { ...r, bankAccountsConfirmedBy: [SOMEONE] }), true, role);
      assert.equal(can(actors[role], 'payment_batch.export', { ...r, bankAccountsConfirmedBy: [] }), true, role);
      assert.equal(can(actors[role], 'payment_batch.export', { ...r, bankAccountsConfirmedBy: [SOMEONE, ME] }), false, role);
      assert.equal(can(actors[role], 'payment_batch.export', { ...r, bankAccountsConfirmedBy: [ME], access: { ownerSefDecisions: false, confirmAndExport: true } }), true, role);
      assert.equal(can(actors[role], 'payment_batch.export', { ...r }), false, `${role}, confirmers unknown`);
    }
  });
});

describe('can(): per-company settings', () => {
  test('an owner accepts or rejects in SEF only when the agency gives them the right', () => {
    const access = { ownerSefDecisions: true, confirmAndExport: false };
    for (const action of ['case.accept_in_sef', 'case.reject_in_sef'] as const) {
      assert.equal(can(actors.client_owner, action, where.company), false);
      assert.equal(can(actors.client_owner, action, { ...where.company, access }), true);
      assert.equal(can(actors.client_owner, action, { ...where.otherCompany, access }), false, 'not at another company');
      assert.equal(can(actors.client_approver, action, { ...where.company, access }), false, 'the right is the owner’s only');
      assert.equal(can(actors.client_viewer, action, { ...where.company, access }), false);
    }
    assert.equal(can(actors.client_owner, 'approval.decide', where.company), true, 'an owner can always approve');
  });

  test('parseAccessSettings: defaults for null and anything that is not true', () => {
    assert.deepEqual(parseAccessSettings(null), { ownerSefDecisions: false, confirmAndExport: false });
    assert.deepEqual(parseAccessSettings({ ownerSefDecisions: 'yes', confirmAndExport: true, other: 1 }), { ownerSefDecisions: false, confirmAndExport: true });
    assert.deepEqual(parseAccessSettings([true]), { ownerSefDecisions: false, confirmAndExport: false });
  });
});

describe('can(): deny by default', () => {
  test('an unknown action is denied to every role', () => {
    for (const role of ROLES) {
      for (const action of ['case.delete', '', 'CASE.VIEW', 'case.view ']) assert.equal(can(actors[role], action, where.location), false, `${role} ${action}`);
    }
  });

  test('a user with no membership is denied everything', () => {
    const nobody: Actor = { userId: ME, orgId: ORG, ...none };
    for (const action of ACTIONS) for (const position of POSITIONS) assert.equal(can(nobody, action, { ...where[position], ...neutral, invitedRole: 'receiver' }), false);
  });

  test('a bookkeeper assignment counts only with the bookkeeper role; a location needs its company', () => {
    const assignedOnly: Actor = { userId: ME, orgId: ORG, ...none, assignedCompanyIds: [COMPANY] };
    assert.equal(can(assignedOnly, 'case.view', where.company), false);
    assert.equal(can(actors.receiver, 'receipt.create', { orgId: ORG, locationId: LOCATION }), false);
  });

  test('several memberships in one org: the union', () => {
    const both: Actor = { userId: ME, orgId: ORG, ...none, companyRoles: { [OTHER_COMPANY]: 'client_viewer' }, locationRoles: { [LOCATION]: 'receiver' } };
    assert.equal(can(both, 'receipt.create', where.location), true);
    assert.equal(can(both, 'case.view', where.otherCompany), true);
    assert.equal(can(both, 'case.view', where.company), false);
  });
});
