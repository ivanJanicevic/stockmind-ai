// Authentication storage for better-auth (E04-T1, ADR 006).
//
// The user: better-auth's user model is mapped onto app_user (custom model
// and field names in apps/api/src/auth.ts) instead of a second user table
// linked one-to-one. Every foreign key in the schema already points at
// app_user, so there is one id per person and nothing to keep in sync. The
// columns better-auth needs are added here: email_verified, image,
// updated_at, and two_factor_enabled for the two-factor plugin. Emails are
// stored lowercase, because better-auth looks users up by the lowercased
// address.
//
// The tables: session, account (a Google identity linked to a user),
// verification (magic-link tokens, stored hashed, and two-factor challenges)
// and two_factor (the encrypted TOTP secret and backup codes). None of them
// has an org_id: a login happens before any organization is known.
//
// The role: stockmind_auth is the login of the auth module's own pool. It
// does not bypass row-level security; it gets grants on the auth tables only,
// plus narrow policies of its own:
// - app_user: read every user (the login lookup by email) and update only the
//   columns better-auth writes; no insert or delete (invitations, E04-T3,
//   create users);
// - the three membership tables and organization / company / location: read
//   only the rows of the user named by the transaction-local app.auth_user_id
//   (for GET /api/me and the MFA rule), and only the id, name and role
//   columns.
// Everything else (every tenant table, the evidence tables) has no grant, so
// it stays unreachable. Without BYPASSRLS a grant added by mistake later
// still shows no rows: the tenant policy needs app.org_id, and the auth pool
// never sets it.
//
// The app role and support get no grant on the auth tables (the default
// privileges of 0009 would give them DML): session tokens, OAuth tokens and
// TOTP secrets stay with the auth module.

import type { Kysely } from 'kysely';

import { asOwner } from './_sql.js';

const AUTH_USER = `nullif(current_setting('app.auth_user_id', true), '')::uuid`;
const AUTH_TABLES = 'session, account, verification, two_factor';

export const up = (db: Kysely<any>) =>
  asOwner(
    db,
    `
do $$
begin
  if not exists (select from pg_roles where rolname = 'stockmind_auth') then
    create role stockmind_auth login;
  end if;
  if exists (select from pg_roles where rolname = 'stockmind_auth' and (rolsuper or rolbypassrls)) then
    raise exception 'stockmind_auth must not be a superuser or bypass row-level security';
  end if;
end
$$;
grant usage on schema public to stockmind_auth;

-- The owner is under forced row-level security too, with no UPDATE policy on
-- app_user, so lift the force for this one statement.
alter table app_user no force row level security;
update app_user set email = lower(email) where email <> lower(email);
alter table app_user force row level security;
alter table app_user
  add constraint app_user_email_lowercase check (email = lower(email)),
  add column email_verified boolean not null default false,
  add column image text,
  add column updated_at timestamptz not null default now(),
  add column two_factor_enabled boolean not null default false;

create table session (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references app_user (id) on delete cascade,
  token text not null unique,
  expires_at timestamptz not null,
  ip_address text,
  user_agent text,
  -- Set when the user passed TOTP (or a backup code) in this session; the API
  -- refuses data endpoints to an enrolled user until then (apps/api).
  mfa_verified_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index session_user_idx on session (user_id);

create table account (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references app_user (id) on delete cascade,
  account_id text not null,
  provider_id text not null,
  access_token text,
  refresh_token text,
  id_token text,
  access_token_expires_at timestamptz,
  refresh_token_expires_at timestamptz,
  scope text,
  password text, -- unused: no password sign-in (ADR 006)
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (provider_id, account_id)
);
create index account_user_idx on account (user_id);

create table verification (
  id uuid primary key default gen_random_uuid(),
  identifier text not null,
  value text not null,
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index verification_identifier_idx on verification (identifier);

create table two_factor (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null unique references app_user (id) on delete cascade,
  secret text not null,
  backup_codes text not null,
  verified boolean not null default true,
  failed_verification_count integer not null default 0,
  locked_until timestamptz
);

revoke all on ${AUTH_TABLES} from stockmind_app, stockmind_support;
grant select, insert, update, delete on ${AUTH_TABLES} to stockmind_auth;

grant select on app_user to stockmind_auth;
grant update (email_verified, image, updated_at, two_factor_enabled) on app_user to stockmind_auth;
create policy auth_login_read on app_user for select to stockmind_auth using (true);
create policy auth_login_update on app_user for update to stockmind_auth using (true) with check (true);

grant select (org_id, user_id, role) on org_membership to stockmind_auth;
grant select (org_id, company_id, user_id, role) on company_membership to stockmind_auth;
grant select (org_id, location_id, user_id, role) on location_membership to stockmind_auth;
grant select (id, name) on organization to stockmind_auth;
grant select (id, org_id, name) on company to stockmind_auth;
grant select (id, org_id, name) on location to stockmind_auth;

create policy auth_own_membership on org_membership for select to stockmind_auth using (user_id = ${AUTH_USER});
create policy auth_own_membership on company_membership for select to stockmind_auth using (user_id = ${AUTH_USER});
create policy auth_own_membership on location_membership for select to stockmind_auth using (user_id = ${AUTH_USER});
create policy auth_own_membership on organization for select to stockmind_auth using (
  exists (select from org_membership m where m.org_id = organization.id and m.user_id = ${AUTH_USER})
);
create policy auth_own_membership on company for select to stockmind_auth using (
  exists (select from company_membership m where m.org_id = company.org_id and m.company_id = company.id and m.user_id = ${AUTH_USER})
);
create policy auth_own_membership on location for select to stockmind_auth using (
  exists (select from location_membership m where m.org_id = location.org_id and m.location_id = location.id and m.user_id = ${AUTH_USER})
);
`
  );

// The role stays, like the roles of 0001: other databases in the cluster may
// still use it.
export const down = (db: Kysely<any>) =>
  asOwner(
    db,
    `
drop policy auth_own_membership on location;
drop policy auth_own_membership on company;
drop policy auth_own_membership on organization;
drop policy auth_own_membership on location_membership;
drop policy auth_own_membership on company_membership;
drop policy auth_own_membership on org_membership;
revoke select on org_membership, company_membership, location_membership, organization, company, location from stockmind_auth;

drop policy auth_login_update on app_user;
drop policy auth_login_read on app_user;
revoke all on app_user from stockmind_auth;

drop table two_factor;
drop table verification;
drop table account;
drop table session;

alter table app_user
  drop column two_factor_enabled,
  drop column updated_at,
  drop column image,
  drop column email_verified,
  drop constraint app_user_email_lowercase;
revoke usage on schema public from stockmind_auth;
`
  );
