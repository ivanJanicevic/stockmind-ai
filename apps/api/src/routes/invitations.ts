// Invitations (E04-T3): agencies bring in their own people and their clients'
// people, with the role and scope fixed in the invite.
//
// Who may invite whom is can()'s user.invite (packages/domain access.ts): an
// agency admin anyone; a bookkeeper client roles and receivers of an assigned
// company; an owner receivers of their company. The invited role and its
// company or location are the resource, so a bookkeeper naming an unassigned
// company gets 404 and an owner inviting an owner 403.
//
// The link: /invite/<token> in the web app, 32 random bytes; the database
// keeps only the token's sha256. Valid for INVITE_DAYS, once, until revoked.
// It is mailed to the invitee (Serbian and English) and returned once to the
// inviter, who may share it as plain text (Viber, SMS).
//
// Accepting, for someone who may not have an account yet (no open sign-up,
// E04-T1):
// 1. GET  /api/invite/:token             what the invite is for, or why it
//                                        no longer works (404 / 410);
// 2. POST /api/invite/:token/prepare     creates the app_user of the invited
//    POST /api/invite/:token/magic-link  email if there is none; magic-link
//                                        then mails a sign-in link to the
//                                        invited email (never another one)
//                                        that comes back to the invite page;
//    or Google sign-in from the web app after prepare: it links only to the
//    user with the Google account's email;
// 3. POST /api/invite/:token/accept      signed in: the session's email must
//                                        be the invited email; the
//                                        membership is the invitation's
//                                        (addMembership), never the request's.
//
// The app role can't insert into app_user (0010) and, before the organization
// is known, can't see the invitation (tenant policy). So steps 1 and 2 run on
// the auth pool (stockmind_auth) with app.invite_token_hash set to the hash of
// the token, and its policies (migration 20261219_e04t3_invitations) show
// that one invitation and allow inserting only its invitee while it is
// pending. Step 3 and everything else run as the app role in withTenant.
//
// Removing a member (POST /api/memberships/remove) needs user.invite for the
// member's role at that scope (who may invite a role may remove it), and ends
// every session of that user at once (deleted on the auth pool, which owns
// the session table).
//
// Audited: invitation.create, invitation.revoke, invitation.accept,
// user.create (a new invitee), membership.create / membership.remove
// (memberships.ts), auth.sessions_revoked.

import { createHash, randomBytes } from 'node:crypto';

import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { sql, type Transaction } from 'kysely';

import { audit } from '../../../../packages/db/src/audit.js';
import type { Db } from '../../../../packages/db/src/client.js';
import { addMembership, removeMembership, type MembershipTarget, type NewMembership } from '../../../../packages/db/src/repositories/memberships.js';
import { withTenant, type Tx } from '../../../../packages/db/src/tx.js';
import {
  can,
  isRole,
  ROLE_SCOPE,
  ROLES,
  type CompanyRole,
  type LocationRole,
  type OrgRole,
  type Resource,
  type Role,
  type RoleScope,
} from '../../../../packages/domain/src/access.js';
import type { Auth } from '../auth.js';
import type { AuthDatabase, AuthDb } from '../authDb.js';
import type { Config } from '../config.js';
import { INVITE_DAYS, invitationEmail, type Mailer } from '../mailer.js';
import { authMiddleware, type ApiEnv } from '../middleware.js';
import { actorOf, requirePermission, type ResourceResolver } from '../permissions.js';

export interface InvitationDeps {
  config: Config;
  auth: Auth;
  authDb: AuthDb;
  appDb: Db;
  mailer: Mailer;
}

export type InvitationStatus = 'pending' | 'accepted' | 'revoked' | 'expired';

// One entry of GET /api/invitations.
export interface InvitationSummary {
  id: string;
  email: string;
  name: string | null;
  role: Role;
  scope: RoleScope;
  scopeName: string; // the organization, company or location
  status: InvitationStatus;
  invitedBy: string | null;
  createdAt: string;
  expiresAt: string;
  acceptedAt: string | null;
}

// GET /api/invite/:token, for the landing page.
export interface InvitationView {
  email: string;
  name: string | null;
  role: Role;
  scope: RoleScope;
  orgName: string;
  scopeName: string | null; // the company or location; null for org roles
  inviterName: string | null;
  expiresAt: string;
}

// GET /api/invitations/options: the roles the actor may invite, each with the
// places (the organization, companies or locations) it may invite them to.
export interface InviteTarget {
  companyId?: string;
  locationId?: string;
  name: string;
}
export interface InviteOption {
  role: Role;
  scope: RoleScope;
  targets: InviteTarget[];
}

const DAY_MS = 86_400_000;
const TOKEN = /^[A-Za-z0-9_-]{43}$/; // 32 bytes, base64url
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const CURRENT_ORG = sql<string>`nullif(current_setting('app.org_id', true), '')::uuid`;

const isUuid = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);
const absent = (value: unknown) => value === undefined || value === null;

export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');
export const inviteLink = (config: Config, token: string) => `${new URL(config.appUrl).origin}/invite/${token}`;

// ── The role columns of an invitation ──────────────────────────────────────

interface RoleColumns {
  org_role: OrgRole | null;
  company_id: string | null;
  company_role: CompanyRole | null;
  location_id: string | null;
  location_role: LocationRole | null;
}

const roleOf = (r: RoleColumns): Role => (r.org_role ?? r.company_role ?? r.location_role) as Role;

function membershipOf(r: RoleColumns, userId: string): NewMembership {
  if (r.org_role) return { scope: 'org', userId, role: r.org_role };
  if (r.company_role && r.company_id) return { scope: 'company', userId, companyId: r.company_id, role: r.company_role };
  if (r.location_role && r.location_id) return { scope: 'location', userId, locationId: r.location_id, role: r.location_role };
  throw new Error('an invitation without a role');
}

interface StatusColumns {
  expires_at: Date;
  accepted_at: Date | null;
  revoked_at: Date | null;
}

export const statusOf = (r: StatusColumns, now = new Date()): InvitationStatus =>
  r.accepted_at ? 'accepted' : r.revoked_at ? 'revoked' : r.expires_at.getTime() <= now.getTime() ? 'expired' : 'pending';

// What a link that no longer works answers. None of them grants anything.
const GONE: Record<Exclude<InvitationStatus, 'pending'>, string> = {
  accepted: 'invitation_used',
  revoked: 'invitation_revoked',
  expired: 'invitation_expired',
};
type Refusal = { error: string; status: 404 | 410 };
const INVALID: Refusal = { error: 'invitation_invalid', status: 404 };
const refusalOf = (status: InvitationStatus): Refusal | null => (status === 'pending' ? null : { error: GONE[status], status: 410 });

// ── Request bodies ─────────────────────────────────────────────────────────

export interface InviteInput {
  email: string; // lowercase
  name: string;
  role: Role;
  companyId?: string; // company roles
  locationId?: string; // receivers
}

export function parseInvite(body: unknown): InviteInput | null {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  const email = typeof b.email === 'string' ? b.email.trim().toLowerCase() : '';
  const name = typeof b.name === 'string' ? b.name.trim() : '';
  if (!EMAIL.test(email) || email.length > 254 || name === '' || name.length > 200 || !isRole(b.role)) return null;
  const role = b.role;
  switch (ROLE_SCOPE[role]) {
    case 'org':
      return absent(b.companyId) && absent(b.locationId) ? { email, name, role } : null;
    case 'company':
      return isUuid(b.companyId) && absent(b.locationId) ? { email, name, role, companyId: b.companyId } : null;
    case 'location':
      return isUuid(b.locationId) && absent(b.companyId) ? { email, name, role, locationId: b.locationId } : null;
  }
}

export function parseMemberTarget(body: unknown): MembershipTarget | null {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  if (!isUuid(b.userId)) return null;
  if (b.scope === 'org') return { scope: 'org', userId: b.userId };
  if (b.scope === 'company' && isUuid(b.companyId)) return { scope: 'company', userId: b.userId, companyId: b.companyId };
  if (b.scope === 'location' && isUuid(b.locationId)) return { scope: 'location', userId: b.userId, locationId: b.locationId };
  return null;
}

const json = (c: Context<ApiEnv>): Promise<unknown> => c.req.json().catch(() => null);

const validBody =
  (parse: (body: unknown) => unknown): MiddlewareHandler<ApiEnv> =>
  async (c, next) => {
    if (!parse(await json(c))) return c.json({ error: 'invalid_request' }, 400);
    await next();
  };

// ── Resources for can() ────────────────────────────────────────────────────

async function companyResource(tx: Tx, companyId: string): Promise<Resource | null> {
  const row = await tx.selectFrom('company').select(['id', 'org_id']).where('id', '=', companyId).executeTakeFirst();
  return row ? { orgId: row.org_id, companyId: row.id } : null;
}

async function locationResource(tx: Tx, locationId: string): Promise<Resource | null> {
  const row = await tx.selectFrom('location').select(['id', 'org_id', 'company_id']).where('id', '=', locationId).executeTakeFirst();
  return row ? { orgId: row.org_id, companyId: row.company_id, locationId: row.id } : null;
}

// The place a role is (or would be) held at, with the role as invitedRole.
async function placeResource(tx: Tx, orgId: string, role: Role, place: { companyId?: string | null; locationId?: string | null }): Promise<Resource | null> {
  const scope = ROLE_SCOPE[role];
  const base = scope === 'location' && place.locationId ? await locationResource(tx, place.locationId) : scope === 'company' && place.companyId ? await companyResource(tx, place.companyId) : scope === 'org' ? { orgId } : null;
  return base ? { ...base, invitedRole: role } : null;
}

// POST /api/invitations: the role and place in the body.
const newInvitation: ResourceResolver = async (c, tx) => {
  const input = parseInvite(await json(c));
  return input ? placeResource(tx, c.get('orgId') ?? '', input.role, input) : null;
};

// POST /api/invitations/:id/revoke: the invitation's role and place.
const existingInvitation: ResourceResolver = async (c, tx) => {
  const id = c.req.param('id');
  if (!isUuid(id)) return null;
  const row = await tx
    .selectFrom('invitation')
    .select(['org_id', 'org_role', 'company_id', 'company_role', 'location_id', 'location_role'])
    .where('id', '=', id)
    .executeTakeFirst();
  return row ? placeResource(tx, row.org_id, roleOf(row), { companyId: row.company_id, locationId: row.location_id }) : null;
};

// POST /api/memberships/remove: the member's current role at that place.
const existingMembership: ResourceResolver = async (c, tx) => {
  const target = parseMemberTarget(await json(c));
  if (!target) return null;
  const orgId = c.get('orgId') ?? '';
  switch (target.scope) {
    case 'org': {
      const row = await tx.selectFrom('org_membership').select('role').where('user_id', '=', target.userId).executeTakeFirst();
      return row ? placeResource(tx, orgId, row.role, {}) : null;
    }
    case 'company': {
      const row = await tx.selectFrom('company_membership').select('role').where('company_id', '=', target.companyId).where('user_id', '=', target.userId).executeTakeFirst();
      return row ? placeResource(tx, orgId, row.role, { companyId: target.companyId }) : null;
    }
    case 'location': {
      const row = await tx.selectFrom('location_membership').select('role').where('location_id', '=', target.locationId).where('user_id', '=', target.userId).executeTakeFirst();
      return row ? placeResource(tx, orgId, row.role, { locationId: target.locationId }) : null;
    }
  }
};

// ── The token path on the auth pool ────────────────────────────────────────

interface TokenInvitation extends RoleColumns, StatusColumns {
  id: string;
  org_id: string;
  email: string;
  name: string | null;
  org_name: string;
  company_name: string | null;
  location_name: string | null;
  inviter_name: string | null;
}

type AuthTx = Transaction<AuthDatabase>;

// A transaction on the auth pool in which stockmind_auth sees the invitation
// of this token hash (and only it).
const withInviteToken = <T>(authDb: AuthDb, tokenHash: string, fn: (trx: AuthTx) => Promise<T>): Promise<T> =>
  authDb.transaction().execute(async (trx) => {
    await sql`select set_config('app.invite_token_hash', ${tokenHash}, true)`.execute(trx);
    return fn(trx);
  });

type Lookup = { invitation: TokenInvitation; tokenHash: string } | Refusal;

// The pending invitation of a link, or why the link doesn't work.
async function lookup(authDb: AuthDb, token: string): Promise<Lookup> {
  if (!TOKEN.test(token)) return INVALID;
  const tokenHash = hashToken(token);
  const row = await withInviteToken(authDb, tokenHash, async (trx) => {
    const { rows } = await sql<TokenInvitation>`
      select i.id, i.org_id, i.email, i.name, i.org_role, i.company_id, i.company_role, i.location_id, i.location_role,
        i.expires_at, i.accepted_at, i.revoked_at,
        o.name as org_name, c.name as company_name, l.name as location_name, u.display_name as inviter_name
      from invitation i
      join organization o on o.id = i.org_id
      left join company c on c.org_id = i.org_id and c.id = i.company_id
      left join location l on l.org_id = i.org_id and l.id = i.location_id
      left join app_user u on u.id = i.invited_by
      where i.token_hash = ${tokenHash}`.execute(trx);
    return rows[0];
  });
  if (!row) return INVALID;
  return refusalOf(statusOf(row)) ?? { invitation: row, tokenHash };
}

// The invitee's app_user, created if there is none (stockmind_auth's insert
// policy allows exactly this: the email of a pending invitation of the token
// set in the transaction). Audited in the invitation's organization.
async function ensureInvitee(deps: InvitationDeps, inv: TokenInvitation, tokenHash: string): Promise<void> {
  const displayName = inv.name ?? inv.email.split('@')[0] ?? inv.email;
  const created = await withInviteToken(deps.authDb, tokenHash, async (trx) => {
    const { rows } = await sql<{ id: string }>`
      insert into app_user (email, display_name) values (${inv.email}, ${displayName})
      on conflict do nothing
      returning id`.execute(trx);
    return rows[0]?.id ?? null;
  });
  if (!created) return;
  await withTenant(deps.appDb, inv.org_id, (trx) =>
    audit(trx, { actor: { system: 'invitation' }, action: 'user.create', entity: 'app_user', id: created, before: null, after: { email: inv.email, invitationId: inv.id } })
  );
}

const viewOf = (inv: TokenInvitation): InvitationView => {
  const role = roleOf(inv);
  return {
    email: inv.email,
    name: inv.name,
    role,
    scope: ROLE_SCOPE[role],
    orgName: inv.org_name,
    scopeName: inv.location_name ?? inv.company_name,
    inviterName: inv.inviter_name,
    expiresAt: inv.expires_at.toISOString(),
  };
};

async function isMember(trx: Tx, m: NewMembership): Promise<boolean> {
  switch (m.scope) {
    case 'org':
      return (await trx.selectFrom('org_membership').select('id').where('user_id', '=', m.userId).executeTakeFirst()) !== undefined;
    case 'company':
      return (await trx.selectFrom('company_membership').select('id').where('company_id', '=', m.companyId).where('user_id', '=', m.userId).executeTakeFirst()) !== undefined;
    case 'location':
      return (await trx.selectFrom('location_membership').select('id').where('location_id', '=', m.locationId).where('user_id', '=', m.userId).executeTakeFirst()) !== undefined;
  }
}

// ── Routes ─────────────────────────────────────────────────────────────────

export function invitationRoutes(deps: InvitationDeps): Hono<ApiEnv> {
  const app = new Hono<ApiEnv>();
  const appOrigin = new URL(deps.config.appUrl).origin;
  const signedIn = authMiddleware(deps, { allowPendingMfa: true });
  const tenant = authMiddleware(deps, { tenant: true });
  const ua = (c: Context<ApiEnv>) => {
    const value = c.req.header('user-agent');
    return value ? { ua: value } : {};
  };

  // ── The inviter's side (tenant) ──

  app.get('/api/invitations/options', tenant, async (c) => {
    const tx = c.get('tx');
    if (!tx) return c.json({ error: 'org_required' }, 400);
    const orgId = c.get('orgId') ?? '';
    const actor = await actorOf(c, tx);
    const [org, companies, locations] = await Promise.all([
      tx.selectFrom('organization').select('name').executeTakeFirst(),
      tx.selectFrom('company').select(['id', 'name']).orderBy('name').orderBy('id').execute(),
      tx
        .selectFrom('location as l')
        .innerJoin('company as co', (j) => j.onRef('co.org_id', '=', 'l.org_id').onRef('co.id', '=', 'l.company_id'))
        .select(['l.id', 'l.company_id', 'l.name', 'co.name as company_name'])
        .orderBy('co.name')
        .orderBy('l.name')
        .orderBy('l.id')
        .execute(),
    ]);
    const options: InviteOption[] = [];
    for (const role of ROLES) {
      const scope = ROLE_SCOPE[role];
      const targets: InviteTarget[] =
        scope === 'org'
          ? can(actor, 'user.invite', { orgId, invitedRole: role })
            ? [{ name: org?.name ?? '' }]
            : []
          : scope === 'company'
            ? companies.filter((co) => can(actor, 'user.invite', { orgId, companyId: co.id, invitedRole: role })).map((co) => ({ companyId: co.id, name: co.name }))
            : locations
                .filter((l) => can(actor, 'user.invite', { orgId, companyId: l.company_id, locationId: l.id, invitedRole: role }))
                .map((l) => ({ locationId: l.id, name: `${l.company_name} · ${l.name}` }));
      if (targets.length > 0) options.push({ role, scope, targets });
    }
    c.header('Cache-Control', 'no-store');
    return c.json({ options });
  });

  // The invitations the actor could have sent (the same user.invite rule).
  app.get('/api/invitations', tenant, async (c) => {
    const tx = c.get('tx');
    if (!tx) return c.json({ error: 'org_required' }, 400);
    const orgId = c.get('orgId') ?? '';
    const actor = await actorOf(c, tx);
    const org = await tx.selectFrom('organization').select('name').executeTakeFirst();
    const rows = await tx
      .selectFrom('invitation as i')
      .leftJoin('company as co', (j) => j.onRef('co.org_id', '=', 'i.org_id').onRef('co.id', '=', 'i.company_id'))
      .leftJoin('location as l', (j) => j.onRef('l.org_id', '=', 'i.org_id').onRef('l.id', '=', 'i.location_id'))
      .leftJoin('app_user as u', 'u.id', 'i.invited_by')
      .select([
        'i.id',
        'i.email',
        'i.name',
        'i.org_role',
        'i.company_id',
        'i.company_role',
        'i.location_id',
        'i.location_role',
        'i.expires_at',
        'i.accepted_at',
        'i.revoked_at',
        'i.created_at',
        'co.name as company_name',
        'l.name as location_name',
        'l.company_id as location_company_id',
        'u.display_name as inviter_name',
      ])
      .orderBy('i.created_at', 'desc')
      .orderBy('i.id')
      .execute();
    const now = new Date();
    const invitations: InvitationSummary[] = [];
    for (const r of rows) {
      const role = roleOf(r);
      const scope = ROLE_SCOPE[role];
      const resource: Resource =
        scope === 'org'
          ? { orgId, invitedRole: role }
          : scope === 'company'
            ? { orgId, companyId: r.company_id ?? '', invitedRole: role }
            : { orgId, companyId: r.location_company_id ?? '', locationId: r.location_id ?? '', invitedRole: role };
      if (!can(actor, 'user.invite', resource)) continue;
      invitations.push({
        id: r.id,
        email: r.email,
        name: r.name,
        role,
        scope,
        scopeName: (scope === 'org' ? org?.name : scope === 'company' ? r.company_name : r.location_name) ?? '',
        status: statusOf(r, now),
        invitedBy: r.inviter_name,
        createdAt: r.created_at.toISOString(),
        expiresAt: r.expires_at.toISOString(),
        acceptedAt: r.accepted_at?.toISOString() ?? null,
      });
    }
    c.header('Cache-Control', 'no-store');
    return c.json({ invitations });
  });

  app.post('/api/invitations', tenant, validBody(parseInvite), requirePermission('user.invite', newInvitation), async (c) => {
    const tx = c.get('tx');
    const input = parseInvite(await json(c));
    if (!tx || !input) return c.json({ error: 'invalid_request' }, 400);
    const { user } = c.get('principal');
    const scope = ROLE_SCOPE[input.role];
    const token = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + INVITE_DAYS * DAY_MS);
    const row = await tx
      .insertInto('invitation')
      .values({
        org_id: CURRENT_ORG,
        email: input.email,
        name: input.name,
        org_role: scope === 'org' ? (input.role as OrgRole) : null,
        company_id: input.companyId ?? null,
        company_role: scope === 'company' ? (input.role as CompanyRole) : null,
        location_id: input.locationId ?? null,
        location_role: scope === 'location' ? (input.role as LocationRole) : null,
        token_hash: hashToken(token),
        invited_by: user.id,
        expires_at: expiresAt,
      })
      .returning(['id', 'created_at'])
      .executeTakeFirstOrThrow();
    const recorded = { email: input.email, name: input.name, role: input.role, companyId: input.companyId ?? null, locationId: input.locationId ?? null, expiresAt: expiresAt.toISOString() };
    await audit(tx, { actor: { userId: user.id }, action: 'invitation.create', entity: 'invitation', id: row.id, before: null, after: recorded, ...ua(c) });

    const org = await tx.selectFrom('organization').select('name').executeTakeFirstOrThrow();
    const place = input.locationId
      ? await tx.selectFrom('location').select('name').where('id', '=', input.locationId).executeTakeFirst()
      : input.companyId
        ? await tx.selectFrom('company').select('name').where('id', '=', input.companyId).executeTakeFirst()
        : undefined;
    const link = inviteLink(deps.config, token);
    let emailSent = true;
    try {
      await deps.mailer.send({ to: input.email, ...invitationEmail({ url: link, orgName: org.name, role: input.role, scopeName: place?.name ?? null, inviterName: user.name || user.email }) });
    } catch (error) {
      // The inviter still gets the link to share another way.
      emailSent = false;
      console.error(JSON.stringify({ level: 'error', msg: 'invitation email failed', invitationId: row.id, error: String(error) }));
    }
    const invitation: InvitationSummary = {
      id: row.id,
      email: input.email,
      name: input.name,
      role: input.role,
      scope,
      scopeName: place?.name ?? org.name,
      status: 'pending',
      invitedBy: user.name,
      createdAt: row.created_at.toISOString(),
      expiresAt: expiresAt.toISOString(),
      acceptedAt: null,
    };
    // The link is shown once: only its hash is stored.
    c.header('Cache-Control', 'no-store');
    return c.json({ invitation, link, emailSent }, 201);
  });

  app.post('/api/invitations/:id/revoke', tenant, requirePermission('user.invite', existingInvitation), async (c) => {
    const tx = c.get('tx');
    if (!tx) return c.json({ error: 'org_required' }, 400);
    const row = await tx.selectFrom('invitation').select(['id', 'expires_at', 'accepted_at', 'revoked_at']).where('id', '=', c.req.param('id')).forUpdate().executeTakeFirstOrThrow();
    const status = statusOf(row);
    if (status !== 'pending') return c.json({ error: 'invitation_not_pending', status }, 409);
    const revokedAt = new Date();
    await tx.updateTable('invitation').set({ revoked_at: revokedAt }).where('id', '=', row.id).execute();
    await audit(tx, {
      actor: { userId: c.get('principal').user.id },
      action: 'invitation.revoke',
      entity: 'invitation',
      id: row.id,
      before: { status },
      after: { status: 'revoked', revokedAt: revokedAt.toISOString() },
      ...ua(c),
    });
    return c.json({ status: 'revoked' });
  });

  // Removing a member ends all of their sessions: the next request with any
  // of their cookies is 401.
  app.post('/api/memberships/remove', tenant, validBody(parseMemberTarget), requirePermission('user.invite', existingMembership), async (c) => {
    const tx = c.get('tx');
    const target = parseMemberTarget(await json(c));
    if (!tx || !target) return c.json({ error: 'invalid_request' }, 400);
    const by = { userId: c.get('principal').user.id };
    await removeMembership(tx, by, target);
    const deleted = await deps.authDb.deleteFrom('session').where('user_id', '=', target.userId).executeTakeFirst();
    const sessions = Number(deleted.numDeletedRows);
    await audit(tx, { actor: by, action: 'auth.sessions_revoked', entity: 'app_user', id: target.userId, before: null, after: { sessions, reason: 'membership.remove' }, ...ua(c) });
    return c.json({ removed: true, sessionsRevoked: sessions });
  });

  // ── The invitee's side ──

  // State-changing requests without a session still come from the web app.
  const fromApp: MiddlewareHandler<ApiEnv> = async (c, next) => {
    if (c.req.header('origin') !== appOrigin) return c.json({ error: 'invalid_origin' }, 403);
    await next();
  };

  app.get('/api/invite/:token', async (c) => {
    c.header('Cache-Control', 'no-store');
    const found = await lookup(deps.authDb, c.req.param('token'));
    if ('error' in found) return c.json({ error: found.error }, found.status);
    return c.json({ invitation: viewOf(found.invitation) });
  });

  // Before Google sign-in: the invitee must exist for Google to link to them.
  app.post('/api/invite/:token/prepare', fromApp, async (c) => {
    const found = await lookup(deps.authDb, c.req.param('token'));
    if ('error' in found) return c.json({ error: found.error }, found.status);
    await ensureInvitee(deps, found.invitation, found.tokenHash);
    return c.json({ email: found.invitation.email });
  });

  // A sign-in link to the invited email, back to the invite page.
  app.post('/api/invite/:token/magic-link', fromApp, async (c) => {
    const token = c.req.param('token');
    const found = await lookup(deps.authDb, token);
    if ('error' in found) return c.json({ error: found.error }, found.status);
    await ensureInvitee(deps, found.invitation, found.tokenHash);
    await deps.auth.api.signInMagicLink({ body: { email: found.invitation.email, callbackURL: inviteLink(deps.config, token) }, headers: c.req.raw.headers });
    return c.json({ sentTo: found.invitation.email });
  });

  // The body is ignored: the role and place come from the invitation only.
  app.post('/api/invite/:token/accept', signedIn, async (c) => {
    const principal = c.get('principal');
    // A session that hasn't passed its second factor accepts nothing. A new
    // invitee has none yet; an agency role must enrol right after (/api/me).
    if (principal.mfa.enrolled && !principal.mfa.verified) return c.json({ error: 'mfa_verification_required' }, 403);
    const found = await lookup(deps.authDb, c.req.param('token'));
    if ('error' in found) return c.json({ error: found.error }, found.status);
    const inv = found.invitation;
    if (principal.user.email.toLowerCase() !== inv.email) return c.json({ error: 'email_mismatch' }, 403);

    const userId = principal.user.id;
    const result = await withTenant(deps.appDb, inv.org_id, async (trx): Promise<Refusal | { error: 'already_member'; status: 409 } | { membership: NewMembership }> => {
      const row = await trx
        .selectFrom('invitation')
        .select(['id', 'org_role', 'company_id', 'company_role', 'location_id', 'location_role', 'expires_at', 'accepted_at', 'revoked_at'])
        .where('id', '=', inv.id)
        .forUpdate()
        .executeTakeFirst();
      if (!row) return INVALID;
      const refused = refusalOf(statusOf(row));
      if (refused) return refused;
      const membership = membershipOf(row, userId);
      if (await isMember(trx, membership)) return { error: 'already_member', status: 409 };
      await addMembership(trx, { userId }, membership);
      const acceptedAt = new Date();
      await trx.updateTable('invitation').set({ accepted_by: userId, accepted_at: acceptedAt }).where('id', '=', row.id).execute();
      await audit(trx, {
        actor: { userId },
        action: 'invitation.accept',
        entity: 'invitation',
        id: row.id,
        before: { status: 'pending' },
        after: { status: 'accepted', acceptedBy: userId, acceptedAt: acceptedAt.toISOString() },
        ...ua(c),
      });
      return { membership };
    });
    if ('error' in result) return c.json({ error: result.error }, result.status);
    return c.json({ orgId: inv.org_id, membership: result.membership });
  });

  return app;
}
