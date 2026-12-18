// Tenancy and access (architecture §2): organization → company → location,
// users and their memberships, invitations.
//
// Every tenant table has org_id, unique (org_id, id) and composite foreign
// keys (org_id, parent_id), so a row can only point at rows of its own
// organization (foreign key checks ignore row-level security). The
// organization row itself is filtered on its id.
//
// app_user is global (a user can belong to several organizations) and has no
// org_id and no row-level security; the login lookup is E04 / ADR 006.

import type { Kysely } from 'kysely';

import { asOwner, tenantTable, VALIDITY } from './_sql.js';

export const up = (db: Kysely<any>) =>
  asOwner(
    db,
    `
create table organization (
  id uuid primary key default gen_random_uuid(),
  name text not null check (btrim(name) <> ''),
  kind text not null check (kind in ('agency', 'direct')),
  created_at timestamptz not null default now()
);
${tenantTable('organization', 'id')}

create table app_user (
  id uuid primary key default gen_random_uuid(),
  email text not null check (position('@' in email) > 1),
  display_name text not null,
  created_at timestamptz not null default now(),
  disabled_at timestamptz
);
create unique index app_user_email_uq on app_user (lower(email));

-- A client company. PIB is unique per organization; no PIB or MB checksum
-- constraint (PIB is a verify item, MB is OQ-23).
create table company (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organization (id),
  name text not null check (btrim(name) <> ''),
  pib text not null,
  mb text,
  address text,
  vat_payer boolean not null,
  -- The decision policy (ap.ts Policy) through codec.ts; null = defaults.
  approval_policy jsonb check (approval_policy is null or jsonb_typeof(approval_policy) = 'object'),
  policy_version integer not null default 1 check (policy_version >= 1),
  version integer not null default 1 check (version >= 1),
  created_at timestamptz not null default now(),
  unique (org_id, id),
  unique (org_id, pib)
);
${tenantTable('company')}

-- The payer's own accounts (D8), shaped like supplier_bank_account.
create table company_bank_account (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  company_id uuid not null,
  account_number text not null,
  bank_name text,
  status text not null check (status in ('confirmed', 'pending_confirmation', 'rejected')),
  is_default boolean not null default false,
  source jsonb, -- SourceRef: where the account came from
  verified_by uuid references app_user (id),
  verified_at timestamptz,
  ${VALIDITY},
  created_at timestamptz not null default now(),
  unique (org_id, id),
  unique (org_id, company_id, account_number),
  foreign key (org_id, company_id) references company (org_id, id)
);
create unique index company_bank_account_default_uq on company_bank_account (org_id, company_id) where is_default;
${tenantTable('company_bank_account')}

-- One café or shop: receiving and POS happen here. Business days start at
-- day_cutoff (HH:MM, Belgrade time); 00:00 = the calendar day.
create table location (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  company_id uuid not null,
  name text not null check (btrim(name) <> ''),
  address text,
  day_cutoff text not null default '00:00' check (day_cutoff ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  version integer not null default 1 check (version >= 1),
  created_at timestamptz not null default now(),
  unique (org_id, id),
  foreign key (org_id, company_id) references company (org_id, id)
);
${tenantTable('location')}

create table org_membership (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organization (id),
  user_id uuid not null references app_user (id),
  role text not null check (role in ('agency_admin', 'bookkeeper')),
  created_at timestamptz not null default now(),
  unique (org_id, id),
  unique (org_id, user_id)
);
${tenantTable('org_membership')}

-- A bookkeeper sees only the client companies assigned to them.
create table company_assignment (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  company_id uuid not null,
  user_id uuid not null references app_user (id),
  created_at timestamptz not null default now(),
  unique (org_id, id),
  unique (org_id, company_id, user_id),
  foreign key (org_id, company_id) references company (org_id, id)
);
${tenantTable('company_assignment')}

create table company_membership (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  company_id uuid not null,
  user_id uuid not null references app_user (id),
  role text not null check (role in ('client_owner', 'client_approver', 'client_viewer')),
  created_at timestamptz not null default now(),
  unique (org_id, id),
  unique (org_id, company_id, user_id),
  foreign key (org_id, company_id) references company (org_id, id)
);
${tenantTable('company_membership')}

-- Café staff who receive deliveries.
create table location_membership (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  location_id uuid not null,
  user_id uuid not null references app_user (id),
  role text not null check (role in ('receiver')),
  created_at timestamptz not null default now(),
  unique (org_id, id),
  unique (org_id, location_id, user_id),
  foreign key (org_id, location_id) references location (org_id, id)
);
${tenantTable('location_membership')}

create table invitation (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organization (id),
  email text not null check (position('@' in email) > 1),
  org_role text check (org_role in ('agency_admin', 'bookkeeper')),
  company_id uuid,
  company_role text check (company_role in ('client_owner', 'client_approver', 'client_viewer')),
  location_id uuid,
  location_role text check (location_role in ('receiver')),
  token_hash text not null unique,
  invited_by uuid not null references app_user (id),
  expires_at timestamptz not null,
  accepted_by uuid references app_user (id),
  accepted_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz not null default now(),
  unique (org_id, id),
  check (org_role is not null or company_role is not null or location_role is not null),
  check ((company_id is null) = (company_role is null)),
  check ((location_id is null) = (location_role is null)),
  foreign key (org_id, company_id) references company (org_id, id),
  foreign key (org_id, location_id) references location (org_id, id)
);
${tenantTable('invitation')}
`
  );

export const down = (db: Kysely<any>) =>
  asOwner(
    db,
    `
drop table invitation;
drop table location_membership;
drop table company_membership;
drop table company_assignment;
drop table org_membership;
drop table location;
drop table company_bank_account;
drop table company;
drop table app_user;
drop table organization;
`
  );
