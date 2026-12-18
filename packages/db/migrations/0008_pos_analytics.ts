// POS and analytics (used in Phase 2), plus the two imported registers the
// analytics and the three-way match still need (D7).

import type { Kysely } from 'kysely';

import { asOwner, tenantTable } from './_sql.js';

export const up = (db: Kysely<any>) =>
  asOwner(
    db,
    `
-- One POS export (the CSV is a document) for one location.
create table pos_import (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  company_id uuid not null,
  location_id uuid not null,
  document_id uuid not null,
  period_from date not null,
  period_to date not null,
  row_count integer not null check (row_count >= 0),
  imported_by uuid references app_user (id),
  imported_at timestamptz not null default now(),
  unique (org_id, id),
  unique (org_id, location_id, document_id),
  check (period_to >= period_from),
  foreign key (org_id, company_id) references company (org_id, id),
  foreign key (org_id, location_id) references location (org_id, id),
  foreign key (org_id, document_id) references document (org_id, id)
);
${tenantTable('pos_import')}

-- One line of a fiscal receipt (PFR). sale_date / sale_time are Belgrade
-- local time as printed; business_day applies the location's day cut-off.
-- source_line is the row in the imported file. Prices incl. VAT.
create table pos_receipt_line (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  pos_import_id uuid not null,
  location_id uuid not null,
  source_line integer not null check (source_line >= 1),
  pfr_number text not null,
  transaction_type text not null check (transaction_type in ('sale', 'refund')),
  sale_date date not null,
  sale_time time not null,
  business_day date not null,
  product_id uuid,
  product_code text not null,
  name text not null,
  quantity numeric not null,
  unit_price numeric not null,
  vat_rate numeric not null check (vat_rate >= 0),
  amount bigint not null,
  payment_method text not null check (payment_method in ('card', 'cash')),
  unique (org_id, id),
  unique (org_id, pos_import_id, source_line),
  foreign key (org_id, pos_import_id) references pos_import (org_id, id),
  foreign key (org_id, location_id) references location (org_id, id),
  foreign key (org_id, product_id) references product (org_id, id)
);
create index pos_receipt_line_day_idx on pos_receipt_line (org_id, location_id, business_day);
${tenantTable('pos_receipt_line')}

-- The purchase register (nabavne_cene.csv): agreed prices and delivered
-- quantities per invoice line. Until E09 or E15 derive purchases from
-- confirmed receipts. supplier_id is null for a supplier with no master
-- record (the bakery of invoice 02).
create table purchase_register_line (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  company_id uuid not null,
  document_id uuid not null,
  source_line integer not null check (source_line >= 1),
  purchase_date date not null,
  supplier_id uuid,
  supplier_name text not null,
  invoice_no text not null,
  note_no text not null,
  supplier_code text not null,
  name text not null,
  unit text not null,
  quantity numeric not null,
  unit_price numeric not null, -- excl. VAT
  vat_rate numeric not null check (vat_rate >= 0),
  total_incl_vat bigint not null,
  unique (org_id, id),
  unique (org_id, document_id, source_line),
  foreign key (org_id, company_id) references company (org_id, id),
  foreign key (org_id, document_id) references document (org_id, id),
  foreign key (org_id, supplier_id) references supplier (org_id, id)
);
create index purchase_register_line_invoice_idx on purchase_register_line (org_id, company_id, invoice_no);
${tenantTable('purchase_register_line')}

-- Actual monthly operating costs (troskovi.csv), excl. VAT. Until E09 or E15
-- derive them from booked invoices.
create table operating_cost (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  company_id uuid not null,
  document_id uuid not null,
  source_line integer not null check (source_line >= 1),
  month text not null check (month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  category text not null,
  net_amount bigint not null,
  unique (org_id, id),
  unique (org_id, document_id, source_line),
  foreign key (org_id, company_id) references company (org_id, id),
  foreign key (org_id, document_id) references document (org_id, id)
);
${tenantTable('operating_cost')}

-- Computed analytics rows with their sources (codec.ts), and the code
-- version that computed them.
create table analytics_snapshot (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  company_id uuid not null,
  location_id uuid,
  kind text not null,
  period_from date not null,
  period_to date not null,
  rows jsonb not null check (jsonb_typeof(rows) = 'array'),
  code_version text not null check (btrim(code_version) <> ''),
  computed_at timestamptz not null default now(),
  unique (org_id, id),
  check (period_to >= period_from),
  foreign key (org_id, company_id) references company (org_id, id),
  foreign key (org_id, location_id) references location (org_id, id)
);
${tenantTable('analytics_snapshot')}

-- An analyst finding about one cited row (row_id, e.g. STOCK-…, TREND-106),
-- accepted or rejected by a person. sources must not be empty.
create table finding (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  company_id uuid not null,
  snapshot_id uuid,
  agent_call_id uuid,
  row_id text not null,
  severity text not null check (severity in ('high', 'medium', 'low')),
  headline text not null,
  explanation text not null,
  action text not null,
  sources jsonb not null check (jsonb_typeof(sources) = 'array' and jsonb_array_length(sources) > 0),
  status text not null default 'pending' check (status in ('pending', 'accepted', 'rejected')),
  decided_by uuid references app_user (id),
  decided_at timestamptz,
  created_at timestamptz not null default now(),
  unique (org_id, id),
  check (status = 'pending' or (decided_by is not null and decided_at is not null)),
  foreign key (org_id, company_id) references company (org_id, id),
  foreign key (org_id, snapshot_id) references analytics_snapshot (org_id, id),
  foreign key (org_id, agent_call_id) references agent_call (org_id, id)
);
${tenantTable('finding')}

-- The weekly summary per company (a Review, codec.ts).
create table digest (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  company_id uuid not null,
  period_from date not null,
  period_to date not null,
  review jsonb not null check (jsonb_typeof(review) = 'object'),
  sources jsonb not null default '[]' check (jsonb_typeof(sources) = 'array'),
  agent_call_id uuid,
  created_at timestamptz not null default now(),
  sent_at timestamptz,
  unique (org_id, id),
  check (period_to >= period_from),
  foreign key (org_id, company_id) references company (org_id, id),
  foreign key (org_id, agent_call_id) references agent_call (org_id, id)
);
${tenantTable('digest')}
`
  );

export const down = (db: Kysely<any>) =>
  asOwner(
    db,
    `
drop table digest;
drop table finding;
drop table analytics_snapshot;
drop table operating_cost;
drop table purchase_register_line;
drop table pos_receipt_line;
drop table pos_import;
`
  );
