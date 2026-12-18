// E10-T5: claims and hold explanations, at most one of each per case version.
//
// claim already exists (0007_ap). An agent-drafted claim (agent_call_id set)
// is unique per case version, so a second case.draft_claim for the same
// version can't store a second draft. A person's own claim (no agent call) is
// not limited.
//
// hold_explanation holds the owner's plain-language explanation of a hold
// (explain_hold task): only text that passed the figure guard, with the
// failed checks it cites and their sources. A case without one shows the
// plain list of failed checks instead. A new case version gets its own.

import type { Kysely } from 'kysely';

import { asOwner, tenantTable } from './_sql.js';

export const up = (db: Kysely<any>) =>
  asOwner(
    db,
    `
create unique index claim_agent_case_version_uq on claim (org_id, case_id, case_version) where agent_call_id is not null;

create table hold_explanation (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  case_id uuid not null,
  case_version integer not null check (case_version >= 1),
  match_run_id uuid not null, -- the decided run whose failed checks it explains
  text text not null check (btrim(text) <> ''),
  checks text[] not null check (cardinality(checks) > 0), -- check_result.name of the failed checks it cites
  sources jsonb not null check (jsonb_typeof(sources) = 'array' and sources <> '[]'::jsonb),
  agent_call_id uuid not null,
  created_at timestamptz not null default now(),
  unique (org_id, id),
  unique (org_id, case_id, case_version),
  foreign key (org_id, case_id) references ap_case (org_id, id),
  foreign key (org_id, agent_call_id) references agent_call (org_id, id)
);
${tenantTable('hold_explanation')}
`
  );

export const down = (db: Kysely<any>) =>
  asOwner(
    db,
    `
drop table hold_explanation;
drop index claim_agent_case_version_uq;
`
  );
