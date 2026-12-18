// E07-T4: supplier lines waiting for an item.
//
// item_mapping_proposal holds one open row per supplier code (or, when no code
// is printed, per supplier name and unit) that code could not map to an item:
// the onboarding checklist reads the open rows. A row may carry
// - a name + unit candidate found by code (candidate_supplier_item_id), and
// - a map_items agent proposal (proposed_item_id, confidence, quote), stored
//   with its agent_call_id.
// Neither is applied until a person confirms the row (status, item_id,
// decided_by); only then is a supplier_item written (repositories/items.ts).

import type { Kysely } from 'kysely';

import { asOwner, tenantTable } from './_sql.js';

export const up = (db: Kysely<any>) =>
  asOwner(
    db,
    `
create table item_mapping_proposal (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  company_id uuid not null,
  supplier_id uuid not null,
  supplier_code text check (supplier_code is null or btrim(supplier_code) <> ''),
  supplier_name text not null check (btrim(supplier_name) <> ''),
  unit text not null,
  line_text text not null, -- the whole printed line
  source jsonb not null, -- SourceRef of the line the row was opened for
  candidate_supplier_item_id uuid,
  proposed_item_id uuid,
  confidence text check (confidence in ('high', 'medium', 'low')),
  quote text,
  agent_call_id uuid,
  status text not null default 'open' check (status in ('open', 'confirmed', 'rejected')),
  item_id uuid, -- the item a person confirmed
  supplier_item_id uuid, -- the supplier item the confirmation wrote or reused
  decided_by uuid references app_user (id),
  decided_at timestamptz,
  created_at timestamptz not null default now(),
  unique (org_id, id),
  check (proposed_item_id is null or (agent_call_id is not null and confidence is not null and quote is not null)),
  check ((status = 'open') = (decided_by is null and decided_at is null)),
  check (status <> 'confirmed' or item_id is not null),
  foreign key (org_id, company_id) references company (org_id, id),
  foreign key (org_id, supplier_id) references supplier (org_id, id),
  foreign key (org_id, candidate_supplier_item_id) references supplier_item (org_id, id),
  foreign key (org_id, proposed_item_id) references item (org_id, id),
  foreign key (org_id, agent_call_id) references agent_call (org_id, id),
  foreign key (org_id, item_id) references item (org_id, id),
  foreign key (org_id, supplier_item_id) references supplier_item (org_id, id)
);
-- One open row per supplier code, or per name and unit when there is no code.
create unique index item_mapping_proposal_open_code_uq on item_mapping_proposal (org_id, supplier_id, supplier_code)
  where status = 'open' and supplier_code is not null;
create unique index item_mapping_proposal_open_name_uq on item_mapping_proposal (org_id, supplier_id, lower(supplier_name), lower(unit))
  where status = 'open' and supplier_code is null;
create index item_mapping_proposal_company_idx on item_mapping_proposal (org_id, company_id, status);
${tenantTable('item_mapping_proposal')}
`
  );

export const down = (db: Kysely<any>) => asOwner(db, `drop table item_mapping_proposal;`);
