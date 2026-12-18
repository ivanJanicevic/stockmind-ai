// E07-T6: price-list readings waiting for a person.
//
// price_list_proposal holds one extract_price_list reading of a stored price
// list (document), stored with its agent_call_id: every row as read, with the
// line it was quoted from and the problems code found (checkPriceList). Rows
// with problems are shown, never imported. Nothing is applied until a person
// confirms the proposal (status, decided_by); only then is a price list
// created through createPriceList, and its id kept here
// (repositories/priceListProposals.ts).

import type { Kysely } from 'kysely';

import { asOwner, tenantTable } from './_sql.js';

export const up = (db: Kysely<any>) =>
  asOwner(
    db,
    `
create table price_list_proposal (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  company_id uuid not null,
  supplier_id uuid not null,
  document_id uuid not null,
  agent_call_id uuid not null,
  rows jsonb not null check (jsonb_typeof(rows) = 'array'), -- CheckedPriceListRow[] (codec.ts)
  status text not null default 'open' check (status in ('open', 'confirmed', 'rejected')),
  price_list_id uuid, -- the price list the confirmation created
  decided_by uuid references app_user (id),
  decided_at timestamptz,
  created_at timestamptz not null default now(),
  unique (org_id, id),
  unique (org_id, agent_call_id),
  check ((status = 'open') = (decided_by is null and decided_at is null)),
  check ((status = 'confirmed') = (price_list_id is not null)),
  foreign key (org_id, company_id) references company (org_id, id),
  foreign key (org_id, supplier_id) references supplier (org_id, id),
  foreign key (org_id, document_id) references document (org_id, id),
  foreign key (org_id, agent_call_id) references agent_call (org_id, id),
  foreign key (org_id, price_list_id) references price_list (org_id, id)
);
create index price_list_proposal_company_idx on price_list_proposal (org_id, company_id, status);
${tenantTable('price_list_proposal')}
`
  );

export const down = (db: Kysely<any>) => asOwner(db, `drop table price_list_proposal;`);
