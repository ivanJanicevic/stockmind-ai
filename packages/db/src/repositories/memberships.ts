// Memberships (E04-T2): the actor for can(), and every change to who may do
// what, each audited in the caller's transaction. E04-T3 (invitations) and
// E11 (team settings) call the writes; the API checks user.invite (or the
// agency admin's role) with can() before it calls them.
//
//   loadActor             the user's memberships in the transaction's
//                         organization, as a domain Actor;
//   addMembership         org_membership, company_membership or
//                         location_membership; audited membership.create;
//   changeMembershipRole  audited membership.change_role (the same role
//                         again changes nothing);
//   removeMembership      audited membership.remove;
//   assignCompany / unassignCompany
//                         company_assignment (a bookkeeper's companies);
//                         audited membership.create / membership.remove.
//
// Rows are written in the transaction's tenant (org_id = app.org_id); the
// composite foreign keys refuse a company or location of another
// organization. Removing a member ends their sessions in the API
// (POST /api/memberships/remove, apps/api/src/routes/invitations.ts): the
// session table belongs to the auth role.

import { sql } from 'kysely';

import type { Actor, CompanyRole, LocationRole, OrgRole } from '../../../domain/src/access.js';
import { audit, type Actor as AuditActor } from '../audit.js';
import type { Tx } from '../tx.js';

const CURRENT_ORG = sql<string>`nullif(current_setting('app.org_id', true), '')::uuid`;

export async function loadActor(trx: Tx, orgId: string, userId: string): Promise<Actor> {
  const [org, assignments, companies, locations] = await Promise.all([
    trx.selectFrom('org_membership').select('role').where('org_id', '=', orgId).where('user_id', '=', userId).executeTakeFirst(),
    trx.selectFrom('company_assignment').select('company_id').where('org_id', '=', orgId).where('user_id', '=', userId).execute(),
    trx.selectFrom('company_membership').select(['company_id', 'role']).where('org_id', '=', orgId).where('user_id', '=', userId).execute(),
    trx.selectFrom('location_membership').select(['location_id', 'role']).where('org_id', '=', orgId).where('user_id', '=', userId).execute(),
  ]);
  return {
    userId,
    orgId,
    orgRole: org?.role ?? null,
    assignedCompanyIds: assignments.map((a) => a.company_id),
    companyRoles: Object.fromEntries(companies.map((m) => [m.company_id, m.role])),
    locationRoles: Object.fromEntries(locations.map((m) => [m.location_id, m.role])),
  };
}

// One membership, by its scope.
export type MembershipTarget =
  | { scope: 'org'; userId: string }
  | { scope: 'company'; userId: string; companyId: string }
  | { scope: 'location'; userId: string; locationId: string };

export type NewMembership =
  | { scope: 'org'; userId: string; role: OrgRole }
  | { scope: 'company'; userId: string; companyId: string; role: CompanyRole }
  | { scope: 'location'; userId: string; locationId: string; role: LocationRole };

const TABLE = { org: 'org_membership', company: 'company_membership', location: 'location_membership' } as const;

interface Row {
  id: string;
  role: string;
}

// The row of a target, locked; null when there is none in this org.
async function find(trx: Tx, m: MembershipTarget): Promise<Row | null> {
  switch (m.scope) {
    case 'org':
      return (await trx.selectFrom('org_membership').select(['id', 'role']).where('user_id', '=', m.userId).forUpdate().executeTakeFirst()) ?? null;
    case 'company':
      return (
        (await trx.selectFrom('company_membership').select(['id', 'role']).where('company_id', '=', m.companyId).where('user_id', '=', m.userId).forUpdate().executeTakeFirst()) ??
        null
      );
    case 'location':
      return (
        (await trx.selectFrom('location_membership').select(['id', 'role']).where('location_id', '=', m.locationId).where('user_id', '=', m.userId).forUpdate().executeTakeFirst()) ??
        null
      );
  }
}

const label = (m: MembershipTarget) =>
  m.scope === 'org' ? `user ${m.userId} in the organization` : m.scope === 'company' ? `user ${m.userId} at company ${m.companyId}` : `user ${m.userId} at location ${m.locationId}`;

export async function addMembership(trx: Tx, by: AuditActor, m: NewMembership): Promise<string> {
  let id: string;
  switch (m.scope) {
    case 'org':
      ({ id } = await trx.insertInto('org_membership').values({ org_id: CURRENT_ORG, user_id: m.userId, role: m.role }).returning('id').executeTakeFirstOrThrow());
      break;
    case 'company':
      ({ id } = await trx.insertInto('company_membership').values({ org_id: CURRENT_ORG, company_id: m.companyId, user_id: m.userId, role: m.role }).returning('id').executeTakeFirstOrThrow());
      break;
    case 'location':
      ({ id } = await trx.insertInto('location_membership').values({ org_id: CURRENT_ORG, location_id: m.locationId, user_id: m.userId, role: m.role }).returning('id').executeTakeFirstOrThrow());
      break;
  }
  await audit(trx, { actor: by, action: 'membership.create', entity: TABLE[m.scope], id, before: null, after: { ...m } });
  return id;
}

export async function changeMembershipRole(trx: Tx, by: AuditActor, m: NewMembership): Promise<void> {
  const row = await find(trx, m);
  if (!row) throw new Error(`no membership of ${label(m)}`);
  if (row.role === m.role) return;
  switch (m.scope) {
    case 'org':
      await trx.updateTable('org_membership').set({ role: m.role }).where('id', '=', row.id).execute();
      break;
    case 'company':
      await trx.updateTable('company_membership').set({ role: m.role }).where('id', '=', row.id).execute();
      break;
    case 'location':
      await trx.updateTable('location_membership').set({ role: m.role }).where('id', '=', row.id).execute();
      break;
  }
  await audit(trx, { actor: by, action: 'membership.change_role', entity: TABLE[m.scope], id: row.id, before: { ...m, role: row.role }, after: { ...m } });
}

export async function removeMembership(trx: Tx, by: AuditActor, m: MembershipTarget): Promise<void> {
  const row = await find(trx, m);
  if (!row) throw new Error(`no membership of ${label(m)}`);
  await trx.deleteFrom(TABLE[m.scope]).where('id', '=', row.id).execute();
  await audit(trx, { actor: by, action: 'membership.remove', entity: TABLE[m.scope], id: row.id, before: { ...m, role: row.role }, after: null });
}

export async function assignCompany(trx: Tx, by: AuditActor, a: { userId: string; companyId: string }): Promise<string> {
  const { id } = await trx.insertInto('company_assignment').values({ org_id: CURRENT_ORG, company_id: a.companyId, user_id: a.userId }).returning('id').executeTakeFirstOrThrow();
  await audit(trx, { actor: by, action: 'membership.create', entity: 'company_assignment', id, before: null, after: { ...a } });
  return id;
}

export async function unassignCompany(trx: Tx, by: AuditActor, a: { userId: string; companyId: string }): Promise<void> {
  const row = await trx.selectFrom('company_assignment').select('id').where('company_id', '=', a.companyId).where('user_id', '=', a.userId).forUpdate().executeTakeFirst();
  if (!row) throw new Error(`user ${a.userId} is not assigned to company ${a.companyId}`);
  await trx.deleteFrom('company_assignment').where('id', '=', row.id).execute();
  await audit(trx, { actor: by, action: 'membership.remove', entity: 'company_assignment', id: row.id, before: { ...a }, after: null });
}
