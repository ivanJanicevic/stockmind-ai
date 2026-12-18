// Platform tables: agent calls and the AI budget, the SEF connection, the
// audit log, domain events and the job idempotency guard.
//
// pg-boss keeps its own tables in its own schema, outside row-level security
// (E03-T4); processed_job is ours and is tenant-scoped like everything else.

import type { Kysely } from 'kysely';

import { asOwner, SHA256, tenantTable } from './_sql.js';

export const up = (db: Kysely<any>) =>
  asOwner(
    db,
    `
-- One provider call. Reserved in one transaction, the provider is called
-- outside any transaction, the result is recorded in a second one (E03-T4).
-- idempotency_key = task:subject:version:input_hash: enqueuing the same agent
-- job twice finds the reserved row instead of calling the provider again.
create table agent_call (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organization (id),
  company_id uuid,
  task text not null,
  subject_type text not null,
  subject_id text not null,
  subject_version integer,
  prompt_version text not null,
  provider text not null,
  model text not null,
  input_hash text not null check (input_hash ~ ${SHA256}),
  idempotency_key text not null check (btrim(idempotency_key) <> ''),
  status text not null default 'reserved' check (status in ('reserved', 'succeeded', 'failed')),
  error_kind text, -- e.g. timeout, unparseable, budget_exceeded
  attempts integer not null default 0 check (attempts >= 0),
  input_tokens integer,
  output_tokens integer,
  cost_micros bigint check (cost_micros >= 0),
  latency_ms integer,
  output_storage_key text, -- where the raw output is stored
  result jsonb,
  reserved_at timestamptz not null default now(),
  finished_at timestamptz,
  unique (org_id, id),
  unique (org_id, idempotency_key),
  check (status <> 'failed' or error_kind is not null),
  foreign key (org_id, company_id) references company (org_id, id)
);
${tenantTable('agent_call')}

-- Monthly AI budget per organization (micro-units of the provider currency).
create table ai_budget (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organization (id),
  month text not null check (month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  limit_micros bigint not null check (limit_micros >= 0),
  spent_micros bigint not null default 0 check (spent_micros >= 0),
  currency text not null default 'USD',
  created_at timestamptz not null default now(),
  unique (org_id, id),
  unique (org_id, month)
);
${tenantTable('ai_budget')}

-- The SEF API key is stored encrypted (KMS, E05); never logged.
create table sef_connection (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  company_id uuid not null,
  environment text not null check (environment in ('demo', 'production')),
  api_key_ciphertext bytea not null,
  key_id text not null, -- the KMS key that encrypted it
  health text not null default 'unknown' check (health in ('unknown', 'ok', 'failing')),
  health_checked_at timestamptz,
  last_sync_at timestamptz,
  created_at timestamptz not null default now(),
  unique (org_id, id),
  unique (org_id, company_id, environment),
  foreign key (org_id, company_id) references company (org_id, id)
);
${tenantTable('sef_connection')}

-- Append-only: who did what to which entity, with before / after and the diff
-- (jsonb through codec.ts). The app role gets INSERT and SELECT only (0009).
-- Primary key (id, at) so it can be partitioned by month later; not now.
create table audit_log (
  id uuid not null default gen_random_uuid(),
  at timestamptz not null default now(),
  org_id uuid not null references organization (id),
  company_id uuid,
  actor_kind text not null check (actor_kind in ('user', 'system', 'job')),
  actor_user_id uuid references app_user (id),
  actor_ref text, -- job id or system component
  action text not null check (btrim(action) <> ''),
  entity_type text not null,
  entity_id text not null,
  before jsonb,
  after jsonb,
  diff jsonb,
  ip inet,
  user_agent text,
  primary key (id, at),
  unique (org_id, id, at),
  check (actor_kind <> 'user' or actor_user_id is not null),
  foreign key (org_id, company_id) references company (org_id, id)
);
create index audit_log_entity_idx on audit_log (org_id, entity_type, entity_id, at);
${tenantTable('audit_log')}

-- Event history for the case timeline. Not an outbox: pg-boss is the only
-- outbox (D6) and nothing relays these rows.
create table domain_event (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organization (id),
  company_id uuid,
  type text not null check (btrim(type) <> ''), -- document.received, receipt.confirmed, case.decided…
  entity_type text not null,
  entity_id text not null,
  payload jsonb not null default '{}',
  actor_user_id uuid references app_user (id),
  occurred_at timestamptz not null default now(),
  unique (org_id, id),
  foreign key (org_id, company_id) references company (org_id, id)
);
create index domain_event_entity_idx on domain_event (org_id, entity_type, entity_id, occurred_at);
${tenantTable('domain_event')}

-- pg-boss runs a job at least once: every handler first inserts its key here
-- (on conflict do nothing) and skips the job if the key was already there.
create table processed_job (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organization (id),
  job_key text not null check (btrim(job_key) <> ''),
  job_name text not null,
  job_id text, -- the pg-boss job id
  processed_at timestamptz not null default now(),
  unique (org_id, id),
  unique (org_id, job_key)
);
${tenantTable('processed_job')}
`
  );

export const down = (db: Kysely<any>) =>
  asOwner(
    db,
    `
drop table processed_job;
drop table domain_event;
drop table audit_log;
drop table sef_connection;
drop table ai_budget;
drop table agent_call;
`
  );
