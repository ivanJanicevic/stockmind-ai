// Roles, memberships and the can() policy (E04-T2). Pure: the API loads the
// actor's memberships in the selected organization and the resource, and
// asks can(actor, action, resource). Deny by default: an unknown action, a
// resource of another organization, or one outside every membership's scope
// is refused.
//
// Roles and their scope:
//   org       (org_membership)       agency_admin: every company and location
//                                    of the organization, and the
//                                    organization itself;
//                                    bookkeeper: only the companies assigned
//                                    through company_assignment (and their
//                                    locations);
//   company   (company_membership)   client_owner, client_approver,
//                                    client_viewer: that company and its
//                                    locations;
//   location  (location_membership)  receiver: that location only.
// A user with several memberships in one organization gets the union.
//
// Row-level security keeps every query inside the organization; can()
// decides the role. Both always apply.
//
// Separation of duties and per-company settings (AccessSettings, stored in
// company.access_settings):
// - receipt.adjust: never by the person who confirmed the receipt;
// - payment_batch.export: not by a person who confirmed a bank account in the
//   batch, unless the company allows it (confirmAndExport);
// - case.accept_in_sef / case.reject_in_sef: the owner only if the agency
//   gave them that right (ownerSefDecisions).
// - user.invite: the invited role is part of the resource (E04-T3): an agency
//   admin invites anyone; a bookkeeper client roles and receivers of an
//   assigned company; an owner receivers of their company. The resource is at
//   the invited role's scope (the organization, a company or a location).

export const ORG_ROLES = ['agency_admin', 'bookkeeper'] as const;
export const COMPANY_ROLES = ['client_owner', 'client_approver', 'client_viewer'] as const;
export const LOCATION_ROLES = ['receiver'] as const;

export type OrgRole = (typeof ORG_ROLES)[number];
export type CompanyRole = (typeof COMPANY_ROLES)[number];
export type LocationRole = (typeof LOCATION_ROLES)[number];
export type Role = OrgRole | CompanyRole | LocationRole;
export type RoleScope = 'org' | 'company' | 'location';

export const ROLES: readonly Role[] = [...ORG_ROLES, ...COMPANY_ROLES, ...LOCATION_ROLES];

export const ROLE_SCOPE: Record<Role, RoleScope> = {
  agency_admin: 'org',
  bookkeeper: 'org',
  client_owner: 'company',
  client_approver: 'company',
  client_viewer: 'company',
  receiver: 'location',
};

export const ACTIONS = [
  'case.view',
  'case.accept_in_sef',
  'case.reject_in_sef',
  'claim.send',
  'approval.decide',
  'receipt.create',
  'receipt.confirm',
  'receipt.adjust',
  'supplier.edit',
  'bank_account.confirm',
  'price_list.edit',
  'payment_batch.create',
  'payment_batch.export',
  'period.close',
  'company.settings',
  'user.invite',
] as const;
export type Action = (typeof ACTIONS)[number];

export const isAction = (value: unknown): value is Action => (ACTIONS as readonly unknown[]).includes(value);
export const isRole = (value: unknown): value is Role => (ROLES as readonly unknown[]).includes(value);

// What each role may do inside its scope. A role not listed for an action is
// denied it everywhere.
const ALLOWED: Record<Role, readonly Action[]> = {
  agency_admin: ACTIONS.filter((a) => a !== 'approval.decide'),
  bookkeeper: ACTIONS.filter((a) => a !== 'approval.decide'),
  client_owner: [
    'case.view',
    'case.accept_in_sef', // only with ownerSefDecisions
    'case.reject_in_sef', // only with ownerSefDecisions
    'approval.decide',
    'receipt.create',
    'receipt.confirm',
    'receipt.adjust',
    'bank_account.confirm',
    'price_list.edit',
    'user.invite', // receivers only
  ],
  client_approver: ['case.view', 'approval.decide'],
  client_viewer: ['case.view'],
  receiver: ['receipt.create', 'receipt.confirm'],
};

// Who may invite whom (E04-T3).
const INVITES: Record<Role, readonly Role[]> = {
  agency_admin: ROLES,
  bookkeeper: [...COMPANY_ROLES, ...LOCATION_ROLES],
  client_owner: LOCATION_ROLES,
  client_approver: [],
  client_viewer: [],
  receiver: [],
};

const SEF_DECISIONS: readonly Action[] = ['case.accept_in_sef', 'case.reject_in_sef'];

// The per-company access settings (company.access_settings).
export interface AccessSettings {
  ownerSefDecisions: boolean; // the client owner may accept and reject in SEF
  confirmAndExport: boolean; // one person may confirm a bank account and export a payment batch paying it
}

export const DEFAULT_ACCESS_SETTINGS: AccessSettings = { ownerSefDecisions: false, confirmAndExport: false };

// A stored value (null = defaults); unknown keys and non-boolean values are
// ignored, so a broken row falls back to the stricter default.
export function parseAccessSettings(value: unknown): AccessSettings {
  const v = typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  return {
    ownerSefDecisions: v.ownerSefDecisions === true,
    confirmAndExport: v.confirmAndExport === true,
  };
}

// The user in the selected organization: their memberships there.
export interface Actor {
  userId: string;
  orgId: string;
  orgRole: OrgRole | null; // org_membership (one per user and org)
  assignedCompanyIds: readonly string[]; // company_assignment
  companyRoles: Readonly<Record<string, CompanyRole>>; // company id → role
  locationRoles: Readonly<Record<string, LocationRole>>; // location id → role
}

// What an action is about. No companyId: the organization itself; a
// locationId always comes with its companyId.
export interface Resource {
  orgId: string;
  companyId?: string;
  locationId?: string;
  access?: AccessSettings; // the company's settings; defaults when absent
  confirmedBy?: string | null; // receipt.adjust: who confirmed the receipt
  bankAccountsConfirmedBy?: readonly string[]; // payment_batch.export: who confirmed each account paid
  invitedRole?: Role; // user.invite
}

// The roles the actor holds over the resource: every membership whose scope
// covers it.
export function rolesOver(actor: Actor, resource: Resource): Role[] {
  if (resource.orgId !== actor.orgId) return [];
  const { companyId, locationId } = resource;
  if (locationId !== undefined && companyId === undefined) return [];
  const roles: Role[] = [];
  if (actor.orgRole === 'agency_admin') roles.push('agency_admin');
  if (actor.orgRole === 'bookkeeper' && companyId !== undefined && actor.assignedCompanyIds.includes(companyId)) roles.push('bookkeeper');
  const companyRole = companyId !== undefined ? actor.companyRoles[companyId] : undefined;
  if (companyRole) roles.push(companyRole);
  const locationRole = locationId !== undefined ? actor.locationRoles[locationId] : undefined;
  if (locationRole) roles.push(locationRole);
  return roles;
}

// Whether the resource is inside any of the actor's scopes. The API answers
// 404 instead of 403 when it isn't, so it doesn't reveal that it exists.
export const covers = (actor: Actor, resource: Resource): boolean => rolesOver(actor, resource).length > 0;

const invitedScopeMatches = (role: Role, r: Resource): boolean => {
  const scope = ROLE_SCOPE[role];
  if (scope === 'org') return r.companyId === undefined && r.locationId === undefined;
  if (scope === 'company') return r.companyId !== undefined && r.locationId === undefined;
  return r.locationId !== undefined;
};

function allows(role: Role, action: Action, r: Resource): boolean {
  if (!ALLOWED[role].includes(action)) return false;
  if (role === 'client_owner' && SEF_DECISIONS.includes(action)) return (r.access ?? DEFAULT_ACCESS_SETTINGS).ownerSefDecisions;
  if (action === 'user.invite') return r.invitedRole !== undefined && INVITES[role].includes(r.invitedRole) && invitedScopeMatches(r.invitedRole, r);
  return true;
}

export function can(actor: Actor, action: string, resource: Resource): boolean {
  if (!isAction(action)) return false;
  // Separation of duties: whatever the role. Missing facts deny.
  if (action === 'receipt.adjust' && (!resource.confirmedBy || resource.confirmedBy === actor.userId)) return false;
  if (action === 'payment_batch.export') {
    const confirmers = resource.bankAccountsConfirmedBy;
    if (!confirmers) return false;
    if (confirmers.includes(actor.userId) && !(resource.access ?? DEFAULT_ACCESS_SETTINGS).confirmAndExport) return false;
  }
  return rolesOver(actor, resource).some((role) => allows(role, action, resource));
}
